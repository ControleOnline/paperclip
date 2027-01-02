import type { Db } from "@paperclipai/db";
import { agentConfigRevisions, agents, heartbeatRuns } from "@paperclipai/db";
import { modelFallbackPolicySchema, type ModelFallbackOption, type ModelFallbackPolicy } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";
import { isAiAuthenticationFailure } from "./ai-auth-failure.js";
import { parseProviderQuotaClockReset } from "./provider-quota-reset.js";
import { parseProviderRetryDelayMs } from "./provider-limit-failure.js";
import { and, eq, gt, ne, notExists, sql } from "drizzle-orm";

type Agent = typeof agents.$inferSelect;

/**
 * ControleOnline fork (issue #5): an agent can keep an ordered list of
 * (adapter, model) options in `runtimeConfig.modelFallback`. When a run fails
 * because the current model is out of allowance for a long period (daily
 * quota, no credit, HTTP 402) or is unavailable, the agent moves to the next
 * option and its task is woken again. At the provider's reported reset (or
 * after `restoreAfterMinutes` when none was given) the agent goes back to its
 * primary configuration. A per-minute
 * limit (RPM/TPM 429) never switches: the run retries on the same model.
 */

export interface ModelFallbackState {
  /** Index into `options` of the option in use. */
  activeIndex: number;
  /** The configuration the agent had before the first switch. */
  primary: { adapterType: string; adapterConfig: Record<string, unknown> };
  switchedAt: string;
  restoreAt: string;
  reason: string;
}

const DEFAULT_RESTORE_AFTER_MINUTES = 60;

/** A daily allowance: waiting seconds does not help, even when the provider says "retry in 23s" (#15). */
export const DAILY_LIMIT_RE = /daily quota|per[s-]?day|rpd/i;
const PER_MINUTE_LIMIT_RE =
  /per[\s-]?minute|\b(?:rpm|tpm)\b|requests? per min|tokens? per min|retry in \d+(?:\.\d+)?\s*s(?:ec(?:onds?)?)?\b|reset after \d+(?:\.\d+)?s\b/i;
const LONG_LIMIT_RE =
  /exceeded your current quota|daily quota|per[\s-]?day|exhausted your (?:daily )?quota|quota (?:has been )?exceeded|insufficient[_\s](?:quota|credits?|balance|funds)|credit balance|out of credits|no (?:remaining )?credits|exceeds? your (?:available |remaining )?credits?|payment required|\b402\b|billing|usage limit|(?:weekly|monthly|session|five[\s-]?hour|5[\s-]?hour) limit|hit your [\w -]{0,20}limit|terminal limit failure|limit (?:reached|exceeded)|\b(?:503|529)\b|overloaded|service unavailable|temporarily unavailable|at capacity/i;
// Claude Code: "There's an issue with the selected model (x). It may not exist or you may not have access to it."
const SELECTED_MODEL_REJECTED_RE = /issue with the selected model\b/i;
const MODEL_UNAVAILABLE_RE =
  /model\b[^.\n]{0,60}\b(?:not found|not available|unavailable|does not exist|is not supported|not supported)|issue with the selected model\b/i;

/**
 * A failure that says the option itself cannot run: rejected or missing
 * credentials, or a missing command. Retrying the same option fails the same way.
 */
const OPTION_BROKEN_RE =
  /\b40[13]\b|unauthori[sz]ed|forbidden|invalid (?:or expired )?(?:credentials?|api[\s_-]?key|token|x-api-key)|api[\s_-]?key[\s_]+not[\s_]+valid|api_key_invalid|(?:expired|missing) (?:credentials?|api[\s_-]?key|token)|authentication (?:failed|required|error)|not (?:logged|signed) in|command not found|spawn \S+ ENOENT/i;

/** Whether a failed run shows its model option cannot run at all (#91). */
export function isBrokenOptionFailure(input: { errorCode?: string | null; errorMessage?: string | null }): boolean {
  return isAiAuthenticationFailure(input.errorCode) || input.errorCode === "configuration_incomplete"
    || OPTION_BROKEN_RE.test(input.errorMessage ?? "") || SELECTED_MODEL_REJECTED_RE.test(input.errorMessage ?? "");
}

/**
 * Set when every option after the primary failed by being broken (#91): until
 * it expires, a primary limit waits instead of moving to those options again.
 * It names the options it judged, so an edited option list is tried again.
 */
type ModelFallbackExhausted = { until: string; options: string };

function readExhausted(agent: Pick<Agent, "runtimeConfig">, policy: ModelFallbackPolicy, now: Date): boolean {
  const raw = (agent.runtimeConfig as Record<string, unknown> | null)?.modelFallbackExhausted as
    Partial<ModelFallbackExhausted> | undefined;
  return Boolean(raw && typeof raw.until === "string" && Date.parse(raw.until) > now.getTime()
    && raw.options === JSON.stringify(policy.options));
}

export function readModelFallbackPolicy(agent: Pick<Agent, "runtimeConfig">): ModelFallbackPolicy | null {
  const raw = (agent.runtimeConfig as Record<string, unknown> | null)?.modelFallback;
  if (raw === undefined || raw === null) return null;
  const parsed = modelFallbackPolicySchema.safeParse(raw);
  if (!parsed.success || parsed.data.options.length === 0) return null;
  return parsed.data;
}

export function readModelFallbackState(agent: Pick<Agent, "runtimeConfig">): ModelFallbackState | null {
  const raw = (agent.runtimeConfig as Record<string, unknown> | null)?.modelFallbackState;
  if (!raw || typeof raw !== "object") return null;
  const state = raw as Partial<ModelFallbackState>;
  if (typeof state.activeIndex !== "number" || !state.primary || typeof state.primary.adapterType !== "string"
    || typeof state.restoreAt !== "string") return null;
  return state as ModelFallbackState;
}


/**
 * ControleOnline fork (#247, #313): when the provider says when its limit
 * resets ("resets 1pm (America/Sao_Paulo)", "retry in 2h", or the run's own
 * reset time), the agent goes back to its primary model then. A weekly limit
 * that resets in days keeps the agent on its fallback until that date:
 * returning earlier only fails again on the exhausted primary.
 * `restoreAfterMinutes` applies only when the provider gave no reset time.
 * An earlier return happens only when another agent on the same account
 * proves the allowance is back (see `primaryAllowanceRestored`).
 */
export function fallbackRestoreAt(input: {
  now: Date; restoreAfterMinutes: number; errorMessage?: string | null; resetAt?: Date | null;
}): Date {
  const { now } = input;
  const byPolicy = now.getTime() + input.restoreAfterMinutes * 60_000;
  const candidates: number[] = [];
  if (input.resetAt && input.resetAt.getTime() > now.getTime()) candidates.push(input.resetAt.getTime());
  const message = input.errorMessage ?? "";
  const clock = message ? parseProviderQuotaClockReset(message, now) : null;
  if (clock && clock.getTime() > now.getTime()) candidates.push(clock.getTime());
  const delay = message ? parseProviderRetryDelayMs(message) : null;
  if (delay !== null && delay > 0) candidates.push(now.getTime() + delay);
  return new Date(candidates.length ? Math.min(...candidates) : byPolicy);
}

/**
 * Whether a failed run should move the agent to its next model option. A
 * per-minute limit waits and retries on the same model instead.
 */
export function shouldSwitchModelAfterFailure(input: {
  errorCode?: string | null;
  errorFamily?: string | null;
  errorMessage?: string | null;
}): boolean {
  const message = input.errorMessage ?? "";
  if (input.errorCode === "model_not_found" || MODEL_UNAVAILABLE_RE.test(message)) return true;
  if (DAILY_LIMIT_RE.test(message)) return true;
  if (PER_MINUTE_LIMIT_RE.test(message)) return false;
  if (LONG_LIMIT_RE.test(message)) return true;
  return input.errorFamily === "provider_quota" || input.errorCode === "provider_quota";
}

function configurationFor(option: ModelFallbackOption, primary: ModelFallbackState["primary"]) {
  const adapterType = option.adapterType ?? primary.adapterType;
  // Shared local-adapter settings (cwd, instructions, skills, timeouts) carry
  // over; another adapter does not inherit the primary adapter's model.
  const base: Record<string, unknown> = { ...primary.adapterConfig };
  if (adapterType !== primary.adapterType) delete base.model;
  const adapterConfig: Record<string, unknown> = { ...base, ...(option.adapterConfig ?? {}) };
  if (option.model) adapterConfig.model = option.model;
  return { adapterType, adapterConfig };
}

export function describeModelConfiguration(configuration: { adapterType: string; adapterConfig: Record<string, unknown> }) {
  const model = typeof configuration.adapterConfig.model === "string" ? configuration.adapterConfig.model : "default model";
  return `${configuration.adapterType}/${model}`;
}

async function saveConfiguration(db: Db, agent: Agent, configuration: {
  adapterType: string; adapterConfig: Record<string, unknown>; runtimeConfig: Record<string, unknown>;
}) {
  return agentService(db).update(agent.id, configuration, {
    allowPendingApprovalConfigUpdate: true,
    recordRevision: { source: "model_fallback", createdByAgentId: null, createdByUserId: null },
  });
}

/**
 * After a failed run: when the failure is a long allowance limit or an
 * unavailable model and the agent has a next option, switch to it. Returns the
 * new configuration, or null when nothing changed.
 */
export async function applyModelFallbackAfterFailure(db: Db, input: {
  agent: Agent;
  runId: string;
  errorCode?: string | null;
  errorFamily?: string | null;
  errorMessage?: string | null;
  /**
   * The failure was already classified as a long allowance limit (a quota
   * whose reset is not minutes away), so the agent would otherwise wait for
   * it (#97). The next option is used instead of waiting.
   */
  longLimit?: boolean;
  /** When the provider said the limit resets (#247). */
  resetAt?: Date | null;
  now?: Date;
}): Promise<{ adapterType: string; adapterConfig: Record<string, unknown>; label: string; restored?: boolean } | null> {
  const { agent } = input;
  const policy = readModelFallbackPolicy(agent);
  if (!policy) return null;
  const state = readModelFallbackState(agent);
  const now = input.now ?? new Date();
  // #91: an option that cannot run (401, missing credential or command) is
  // left for the next one, or for the primary once none is left. A broken
  // primary moves to the first option too, instead of leaving the agent in
  // `error` until a person swaps the key (agents-brain-community: Technical
  // Documenter stuck on gemini API_KEY_INVALID, 2026-12-28).
  const optionBroken = isBrokenOptionFailure(input);
  if (!optionBroken && !(input.longLimit || shouldSwitchModelAfterFailure(input))) return null;
  if (!state && readExhausted(agent, policy, now)) return null;
  const nextIndex = (state?.activeIndex ?? -1) + 1;
  if (nextIndex >= policy.options.length) {
    if (!optionBroken || !state) return null;
    const restoreAfterMinutes = policy.restoreAfterMinutes ?? DEFAULT_RESTORE_AFTER_MINUTES;
    const exhausted: ModelFallbackExhausted = {
      until: new Date(now.getTime() + restoreAfterMinutes * 60_000).toISOString(),
      options: JSON.stringify(policy.options),
    };
    await restorePrimaryModel(db, agent, state, { modelFallbackExhausted: exhausted },
      (input.errorMessage ?? input.errorCode ?? "option unavailable").slice(0, 300));
    return { ...state.primary, label: describeModelConfiguration(state.primary), restored: true };
  }
  const primary = state?.primary ?? {
    adapterType: agent.adapterType,
    adapterConfig: { ...((agent.adapterConfig as Record<string, unknown> | null) ?? {}) },
  };
  const next = configurationFor(policy.options[nextIndex]!, primary);
  const restoreAfterMinutes = policy.restoreAfterMinutes ?? DEFAULT_RESTORE_AFTER_MINUTES;
  const reason = (input.errorMessage ?? input.errorCode ?? "provider limit").slice(0, 300);
  const nextState: ModelFallbackState = {
    activeIndex: nextIndex,
    primary,
    switchedAt: now.toISOString(),
    restoreAt: fallbackRestoreAt({ now, restoreAfterMinutes, errorMessage: input.errorMessage, resetAt: input.resetAt }).toISOString(),
    reason,
  };
  const from = describeModelConfiguration({
    adapterType: agent.adapterType,
    adapterConfig: (agent.adapterConfig as Record<string, unknown> | null) ?? {},
  });
  const label = describeModelConfiguration(next);
  await saveConfiguration(db, agent, {
    ...next,
    runtimeConfig: { ...((agent.runtimeConfig as Record<string, unknown> | null) ?? {}), modelFallbackState: nextState },
  });
  await logActivity(db, {
    companyId: agent.companyId,
    actorType: "system",
    actorId: "model_fallback",
    agentId: agent.id,
    runId: input.runId,
    action: "agent.model_fallback_switched",
    entityType: "agent",
    entityId: agent.id,
    details: { from, to: label, optionIndex: nextIndex, restoreAt: nextState.restoreAt, reason },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "failed to log the model fallback switch"));
  logger.info({ agentId: agent.id, runId: input.runId, from, to: label }, "agent switched to its next model option");
  return { ...next, label };
}

/**
 * Put an agent that is on a fallback option back on its primary configuration
 * once the restore time passed. Returns true when it changed the agent.
 */
export async function restorePrimaryModelIfDue(db: Db, agent: Agent, now = new Date()): Promise<boolean> {
  const state = readModelFallbackState(agent);
  if (!state) return false;
  if (Date.parse(state.restoreAt) <= now.getTime()) {
    await restorePrimaryModel(db, agent, state);
    return true;
  }
  if (!(await primaryAllowanceRestored(db, agent, state))) return false;
  await restorePrimaryModel(db, agent, state, {}, "allowance restored: another agent on the same account succeeded");
  return true;
}

/**
 * ControleOnline fork (#313): agents on the same adapter share the provider
 * account. When another agent that runs on the primary adapter (and is not on
 * a fallback itself) started and finished a successful run after this agent
 * switched, the primary allowance is back before the reported reset. A run
 * that started before the switch does not count: it may have been admitted
 * before the limit was hit.
 *
 * A run row does not record the adapter/model it ran on, so the peer's current
 * configuration only describes runs that started after its last adapter
 * change. A run older than the peer's latest `adapterType`/`adapterConfig`
 * revision (e.g. made on its own fallback before it was restored by time or by
 * `modelFallbackExhausted`) is not proof and is ignored.
 *
 * Assumption: agents with the same `adapterType` in a company share one
 * provider account (credential binding is not compared).
 */
export async function primaryAllowanceRestored(db: Db, agent: Agent, state: ModelFallbackState): Promise<boolean> {
  const switchedAt = new Date(state.switchedAt);
  if (Number.isNaN(switchedAt.getTime())) return false;
  const [later] = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(
      eq(heartbeatRuns.companyId, agent.companyId),
      ne(heartbeatRuns.agentId, agent.id),
      eq(heartbeatRuns.status, "succeeded"),
      gt(heartbeatRuns.startedAt, switchedAt),
      gt(heartbeatRuns.finishedAt, switchedAt),
      eq(agents.companyId, agent.companyId),
      eq(agents.adapterType, state.primary.adapterType),
      sql`${agents.runtimeConfig} -> 'modelFallbackState' is null`,
      notExists(db
        .select({ id: agentConfigRevisions.id })
        .from(agentConfigRevisions)
        .where(and(
          eq(agentConfigRevisions.agentId, heartbeatRuns.agentId),
          gt(agentConfigRevisions.createdAt, heartbeatRuns.startedAt),
          sql`jsonb_exists_any(${agentConfigRevisions.changedKeys}, array['adapterType', 'adapterConfig'])`,
        ))),
    ))
    .limit(1);
  return Boolean(later);
}


/**
 * ControleOnline fork (#247): restore every agent whose restore time passed,
 * also when it has no run finishing (idle, or stopped in error after the
 * fallback model failed). Returns how many agents were restored.
 *
 * agents-brain-community#722: an agent with a run in progress is restored
 * too. On 01/01 the SysAdmin ran back-to-back runs on the OpenCode reserve,
 * each silent for an hour, so it was never idle when the Claude allowance
 * came back at 11:00Z and stayed on the reserve until a gap at 11:30Z, with
 * the exclusive admission frozen meanwhile. The new configuration applies to
 * the next run; the failure of a run that started on the old option does not
 * switch the agent again (see `runPredatesAdapterChange`).
 */
export async function restoreDueModelFallbacks(db: Db, now = new Date()): Promise<number> {
  // #313: every agent on a fallback is checked, not only those whose restore
  // time passed, so a proven early return of the allowance restores it too.
  const due = await db.select().from(agents).where(sql`${agents.runtimeConfig} -> 'modelFallbackState' ->> 'restoreAt' is not null`);
  let restored = 0;
  for (const agent of due) {
    try {
      if (await restorePrimaryModelIfDue(db, agent, now)) restored++;
    } catch (err) {
      logger.warn({ err, agentId: agent.id }, "failed to restore the agent's primary model");
    }
  }
  return restored;
}

async function restorePrimaryModel(
  db: Db, agent: Agent, state: ModelFallbackState, extra: Record<string, unknown> = {}, reason?: string,
) {
  const runtimeConfig: Record<string, unknown> = { ...((agent.runtimeConfig as Record<string, unknown> | null) ?? {}), ...extra };
  delete runtimeConfig.modelFallbackState;
  await saveConfiguration(db, agent, { ...state.primary, runtimeConfig });
  const to = describeModelConfiguration(state.primary);
  await logActivity(db, {
    companyId: agent.companyId,
    actorType: "system",
    actorId: "model_fallback",
    agentId: agent.id,
    action: "agent.model_fallback_restored",
    entityType: "agent",
    entityId: agent.id,
    details: { to, switchedAt: state.switchedAt, ...(reason ? { reason } : {}) },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "failed to log the model fallback restore"));
  logger.info({ agentId: agent.id, to }, "agent restored to its primary model");
}

/** Whether the agent has a model option it has not used yet. */
export function hasNextModelOption(agent: Pick<Agent, "runtimeConfig">, now = new Date()): boolean {
  const policy = readModelFallbackPolicy(agent);
  if (!policy) return false;
  if (!readModelFallbackState(agent) && readExhausted(agent, policy, now)) return false;
  return (readModelFallbackState(agent)?.activeIndex ?? -1) + 1 < policy.options.length;
}

/** A limit that resets within this time is a short rate limit: the agent waits on the same model. */
export const SHORT_LIMIT_MAX_MS = 5 * 60_000;

/** Whether the agent moved to another model after the given time. */
export function modelSwitchedSince(agent: Pick<Agent, "runtimeConfig">, at: Date): boolean {
  const state = readModelFallbackState(agent);
  return Boolean(state && Date.parse(state.switchedAt) >= at.getTime());
}

/**
 * agents-brain-community#722: whether the agent's adapter or model changed
 * after the run started, so the run did not execute on the agent's current
 * configuration (e.g. a reserve run still going when the primary came back).
 * Its failure says nothing about the current option.
 */
export async function runPredatesAdapterChange(db: Db, agentId: string, startedAt: Date | null | undefined): Promise<boolean> {
  if (!startedAt) return false;
  const [changed] = await db.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions).where(and(
    eq(agentConfigRevisions.agentId, agentId),
    gt(agentConfigRevisions.createdAt, startedAt),
    sql`jsonb_exists_any(${agentConfigRevisions.changedKeys}, array['adapterType', 'adapterConfig'])`,
  )).limit(1);
  return Boolean(changed);
}
