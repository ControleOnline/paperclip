import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, aiSubscriptions, issues } from "@paperclipai/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { agentProviderLimitCooldown } from "../native-runtime/native-startup-retry.js";
import { parseObject } from "../../adapters/utils.js";
import { notifyScheduledRetryDispatch } from "../run-dispatch-notifications.js";
import { and, eq, gt, inArray, isNotNull, isNull, max, or, sql } from "drizzle-orm";
import {
  applyModelFallbackAfterFailure, hasNextModelOption, modelSwitchedSince, SHORT_LIMIT_MAX_MS,
} from "../model-fallback.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

export interface ProviderLimitWaitDependencies {
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
}

/** Holds new work while the agent's provider account is out of allowance. */
export function createProviderLimitWait(db: Db, deps: ProviderLimitWaitDependencies) {
  const {
    setRunStatusIfRunning, setWakeupStatus, appendRunEvent, scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote, finalizeAgentStatus,
  } = deps;

  /** Get the cutoff time for discarding evidence from merged subscriptions. */
  async function subscriptionMergedCutoffTime(companyId: string): Promise<Date | undefined> {
    try {
      const [result] = await db
        .select({ maxCreatedAt: max(aiSubscriptions.createdAt) })
        .from(aiSubscriptions)
        .where(and(eq(aiSubscriptions.companyId, companyId), isNotNull(aiSubscriptions.mergedIntoId)));
      return result?.maxCreatedAt ?? undefined;
    } catch (err) {
      // If we can't get the merge cutoff, continue without it.
      logger.debug({ err, companyId }, "could not determine subscription merge cutoff");
      return undefined;
    }
  }

  /**
   * An agent whose provider account recently reported an exhausted allowance
   * would fail new work the same way. Before any workspace or provider work,
   * hold the wake until the reported reset and retry it then. A manual run, a
   * recovering run, a conversation turn, and pool routing (which selects
   * another account) still start, so an operator can always test a repair.
   */
  async function deferRunForProviderLimit(
    run: HeartbeatRun,
    agent: Agent,
    options: { resumingAdmittedRun: boolean; conversation: boolean },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun || options.conversation) return false;
    if (run.invocationSource === "on_demand" && run.triggerDetail === "manual") return false;
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode === "router") return false;
    const now = new Date();
    const subscriptionCutoffAt = await subscriptionMergedCutoffTime(run.companyId);
    const cooldown = await agentProviderLimitCooldown(db, {
      companyId: run.companyId, agentId: run.agentId, runId: run.id, now, subscriptionCutoffAt,
    }).catch((err: unknown) => {
      // Missing evidence must not stop work; the provider still reports its own limit.
      logger.warn({ err, runId: run.id }, "provider limit evidence unavailable before dispatch");
      return null;
    });
    if (!cooldown) return false;
    // ControleOnline fork (#5): the limit belonged to the model the agent used
    // then. An agent that moved to another model option since must not wait.
    if (await modelChangedSinceLimit(db, agent, cooldown.sourceRunId)) return false;
    // ControleOnline fork: agents of one adapter share the provider account. A
    // later run of any of them that the provider answered shows the allowance
    // is back, so this agent does not wait out its own old limit.
    if (cooldown.sourceRunId && await allowanceRestoredSinceLimit(db, agent, cooldown.sourceRunId)) return false;
    const resetAt = cooldown.resetAt.toISOString();
    // #97: an agent with a model option left does not wait out a long limit.
    // It moves to that option now and this work starts again on it.
    const switched = cooldown.resetAt.getTime() - now.getTime() > SHORT_LIMIT_MAX_MS && hasNextModelOption(agent, now)
      ? await applyModelFallbackAfterFailure(db, {
        agent, runId: run.id, errorCode: "provider_quota", errorFamily: "provider_quota",
        errorMessage: `The provider usage limit (${cooldown.category}) is expected to reset at ${resetAt}`,
        longLimit: true, resetAt: cooldown.resetAt, now,
      }).catch((err: unknown) => {
        logger.warn({ err, runId: run.id }, "failed to move the agent to its next model option");
        return null;
      })
      : null;
    const retryAt = switched ? new Date(now.getTime() + 1000) : cooldown.resetAt;
    const message = switched
      ? `The provider usage limit for this agent is expected to reset at ${resetAt}; the agent moved to ${switched.label} and Paperclip starts this work on it.`
      : `The provider usage limit for this agent is expected to reset at ${resetAt}${
        cooldown.resetReported ? "" : " (no reset time was reported, so Paperclip waits one hour)"
      }. Paperclip will start this work then.`;
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      error: message, errorCode: "provider_limit_wait", finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: {
          resetAt, resetReported: cooldown.resetReported, category: cooldown.category,
          sourceRunId: cooldown.sourceRunId, actionUrl: `/agents/${agent.id}/runtime`,
        },
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: "Waiting for the agent's provider usage limit to reset", recordedAt: now.toISOString(),
        },
        retryAt: retryAt.toISOString(),
        ...(switched ? { modelFallback: { to: switched.label } } : {}),
      },
    });
    if (!cancelled.updated) return true;
    const deferred = cancelled.run ?? run;
    // The cancellation is committed. From here the wake must either gain its
    // retry or release its task lock; diagnostics never decide that.
    let scheduled = false;
    try {
      // Scheduling is idempotent per source run, so one more attempt is safe.
      for (let attempt = 1; attempt <= 2 && !scheduled; attempt += 1) {
        try {
          // Each wait is one retry at the reset, even a weekly limit's (#88).
          const retry = await scheduleBoundedRetryForRun(deferred, agent, {
            now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: "provider_limit_retry",
            maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1,
            delayMs: Math.max(1000, retryAt.getTime() - now.getTime() + 1000),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the provider limit retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: scheduled && switched
          ? `Moved to ${switched.label} instead of waiting for the provider usage limit to reset at ${resetAt}`
          : scheduled
          ? `Waiting for the provider usage limit to reset at ${resetAt} before starting work`
          : `The provider usage limit resets at ${resetAt}; this wake could not schedule its retry and released the task`,
        payload: { resetAt, resetReported: cooldown.resetReported, category: cooldown.category, sourceRunId: cooldown.sourceRunId, retryScheduled: scheduled },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the provider limit wait"));
      await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: message })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to settle the provider limit wakeup"));
    } finally {
      try {
        if (!scheduled) await releaseIssueExecutionAndPromote(deferred);
      } finally {
        await finalizeAgentStatus(run.agentId, "cancelled");
      }
    }
    return true;
  }

  return { deferRunForProviderLimit };
}

async function modelChangedSinceLimit(db: Db, agent: Agent, sourceRunId: string | null | undefined): Promise<boolean> {
  if (!sourceRunId) return false;
  const [source] = await db
    .select({
      finishedAt: heartbeatRuns.finishedAt, updatedAt: heartbeatRuns.updatedAt,
      runnerProfileJson: heartbeatRuns.runnerProfileJson,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, agent.companyId)))
    .limit(1);
  if (!source) return false;
  // #156: an operator who moves the agent to another adapter (for example
  // from a Gemini option back to Claude) leaves no fallback state, but the
  // limit belonged to the adapter the source run used.
  if (limitBelongsToOtherModel(agent, source)) return true;
  if (!parseObject(agent.runtimeConfig).modelFallbackState) return false;
  const observedAt = source.finishedAt ?? source.updatedAt;
  return Boolean(observedAt && modelSwitchedSince(agent, observedAt));
}

/**
 * True when the agent's provider accepted work after the limit was reported:
 * a later run of the same agent succeeded or produced provider output, so the allowance was restored (the
 * same rule the limit evidence fold applies before dispatch).
 */
async function allowanceRestoredSinceLimit(db: Db, agent: Agent, sourceRunId: string): Promise<boolean> {
  const [source] = await db
    .select({ finishedAt: heartbeatRuns.finishedAt, updatedAt: heartbeatRuns.updatedAt })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, agent.companyId)))
    .limit(1);
  const observedAt = source?.finishedAt ?? source?.updatedAt;
  if (!observedAt) return false;
  const [later] = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      // Any agent on the same adapter: they share the provider account.
      eq(heartbeatRuns.companyId, agent.companyId),
      inArray(heartbeatRuns.agentId, db.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.companyId, agent.companyId), eq(agents.adapterType, agent.adapterType)))),
      gt(heartbeatRuns.finishedAt, observedAt),
      // Succeeded, or the provider produced output without reporting a limit.
      or(
        eq(heartbeatRuns.status, "succeeded"),
        and(
          sql`coalesce((${heartbeatRuns.resultJson} #>> '{usage,outputTokens}')::numeric, 0) > 0`,
          sql`${heartbeatRuns.resultJson} -> 'providerFailure' is null`,
          or(isNull(heartbeatRuns.errorCode), sql`${heartbeatRuns.errorCode} <> 'provider_limit_wait'`),
        ),
      ),
    ))
    .limit(1);
  return Boolean(later);
}

/**
 * ControleOnline fork (#158, #312): a wait retry is scheduled once, for the reported
 * reset (the recovery monitor's provider quota retry too). When the wait stops holding before then (the agent moved to another
 * adapter or model option, or the retry was scheduled before that rule
 * existed), the retry would still keep the agent's task slot until the old
 * reset. Bring such retries forward to now so the due-retry promotion starts
 * them; the dispatch gate re-checks the limit when they run. A wait that still
 * holds keeps its time.
 */
/** The recovery monitor's retry after a run failed on a provider quota (recovery service). */
export const PROVIDER_QUOTA_RECOVERY_RETRY_REASON = "provider_quota_recovery";

export async function advanceStaleProviderLimitRetries(
  db: Db,
  scope: { companyId?: string } = {},
  now = new Date(),
): Promise<string[]> {
  const waiting = await db
    .select({
      id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, retryOfRunId: heartbeatRuns.retryOfRunId,
      scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.status, "scheduled_retry"),
      inArray(heartbeatRuns.scheduledRetryReason, [AI_CONNECTION_POOL_WAIT_RETRY_REASON, PROVIDER_QUOTA_RECOVERY_RETRY_REASON]),
      gt(heartbeatRuns.scheduledRetryAt, now),
      isNotNull(heartbeatRuns.retryOfRunId),
      scope.companyId ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
    ))
    .limit(100);
  const advanced: string[] = [];
  for (const retry of waiting) {
    try {
      const [previous] = await db
        .select({ errorCode: heartbeatRuns.errorCode, resultJson: heartbeatRuns.resultJson })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, retry.retryOfRunId!))
        .limit(1);
      // A wait retry follows the cancelled wake, which names the run that
      // reported the limit. #312: a recovery retry follows the failed run
      // itself, which is the limit evidence.
      const sourceRunId = retry.scheduledRetryReason === PROVIDER_QUOTA_RECOVERY_RETRY_REASON
        ? (previous ? retry.retryOfRunId : null)
        : previous?.errorCode === "provider_limit_wait"
          ? text(parseObject(parseObject(previous.resultJson).providerLimitWait).sourceRunId)
          : null;
      if (!sourceRunId) continue;
      const [agent] = await db.select().from(agents).where(eq(agents.id, retry.agentId)).limit(1);
      if (!agent) continue;
      if (!(await modelChangedSinceLimit(db, agent, sourceRunId)) && !(await allowanceRestoredSinceLimit(db, agent, sourceRunId))) continue;
      // The schedule change and its dispatch signal must share a transaction.
      const updated = await db.transaction(async (tx) => {
        const rows = await tx
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: now, updatedAt: now })
          .where(and(
            eq(heartbeatRuns.id, retry.id),
            eq(heartbeatRuns.status, "scheduled_retry"),
            gt(heartbeatRuns.scheduledRetryAt, now),
          ))
          .returning({ id: heartbeatRuns.id });
        if (rows.length > 0) await notifyScheduledRetryDispatch(tx, { companyId: agent.companyId, runId: retry.id });
        return rows;
      });
      if (updated.length > 0) {
        advanced.push(retry.id);
        logger.info({ runId: retry.id, sourceRunId }, "provider limit wait no longer holds; retry brought forward");
      }
    } catch (err) {
      logger.warn({ err, runId: retry.id }, "failed to re-check a provider limit wait retry");
    }
  }
  return advanced;
}

/**
 * ControleOnline fork (#110): the issue quota monitor ("AI provider quota") is
 * scheduled for the reported reset, which can be hours or days away. When the
 * allowance is shown to be back earlier (a later answered run on the same
 * provider account, or the agent moved to another adapter/model option), the
 * monitor still waited for its old time, so the task sat idle until someone
 * pressed Retry. Bring such monitors forward to now: the monitor tick then
 * wakes the agent through the same path as a scheduled check, and the dispatch
 * gate re-checks the limit before any provider work.
 */
export async function advanceProviderQuotaMonitors(
  db: Db,
  scope: { companyId?: string } = {},
  now = new Date(),
): Promise<string[]> {
  const waiting = await db
    .select({
      id: issues.id, companyId: issues.companyId, identifier: issues.identifier,
      monitorNextCheckAt: issues.monitorNextCheckAt,
      sourceRunId: sql<string | null>`${issues.executionPolicy} #>> '{monitor,externalRef}'`,
    })
    .from(issues)
    .where(and(
      sql`${issues.executionPolicy} #>> '{monitor,serviceName}' = ${PROVIDER_QUOTA_MONITOR_SERVICE_NAME}`,
      gt(issues.monitorNextCheckAt, now),
      isNull(issues.monitorWakeRequestedAt),
      inArray(issues.status, ["in_progress", "in_review"]),
      scope.companyId ? eq(issues.companyId, scope.companyId) : undefined,
    ))
    .limit(100);
  const advanced: string[] = [];
  for (const issue of waiting) {
    try {
      const sourceRunId = text(issue.sourceRunId);
      if (!sourceRunId || !UUID_RE.test(sourceRunId)) continue;
      const [source] = await db
        .select({ agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, issue.companyId)))
        .limit(1);
      if (!source) continue;
      const [agent] = await db.select().from(agents).where(eq(agents.id, source.agentId)).limit(1);
      if (!agent) continue;
      const changed = await modelChangedSinceLimit(db, agent, sourceRunId);
      const restored = !changed && await allowanceRestoredSinceLimit(db, agent, sourceRunId);
      if (!changed && !restored) continue;
      const nowIso = now.toISOString();
      const updated = await db.transaction(async (tx) => {
        const rows = await tx
          .update(issues)
          .set({
            monitorNextCheckAt: now,
            executionPolicy: sql`jsonb_set(${issues.executionPolicy}, '{monitor,nextCheckAt}', to_jsonb(${nowIso}::text))`,
            executionState: sql`case when ${issues.executionState} #> '{monitor}' is not null
              then jsonb_set(${issues.executionState}, '{monitor,nextCheckAt}', to_jsonb(${nowIso}::text))
              else ${issues.executionState} end`,
            updatedAt: now,
          })
          .where(and(
            eq(issues.id, issue.id),
            eq(issues.monitorNextCheckAt, issue.monitorNextCheckAt!),
            isNull(issues.monitorWakeRequestedAt),
          ))
          .returning({ id: issues.id });
        if (rows.length > 0) await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        return rows;
      });
      if (updated.length === 0) continue;
      advanced.push(issue.id);
      await logActivity(db, {
        companyId: issue.companyId, actorType: "system", actorId: "recovery", agentId: null, runId: null,
        action: "issue.monitor_advanced", entityType: "issue", entityId: issue.id,
        details: {
          identifier: issue.identifier, source: "recovery.provider_quota", serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
          previousNextCheckAt: issue.monitorNextCheckAt!.toISOString(), nextCheckAt: nowIso, sourceRunId,
          reason: changed ? "model_changed_since_limit" : "allowance_restored_since_limit",
        },
      }).catch((err: unknown) => logger.warn({ err, issueId: issue.id }, "failed to record the quota monitor advance"));
      logger.info({ issueId: issue.id, sourceRunId }, "provider quota is back; issue quota monitor brought forward");
    } catch (err) {
      logger.warn({ err, issueId: issue.id }, "failed to re-check an issue provider quota monitor");
    }
  }
  return advanced;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True when the run that reported the limit was dispatched to an adapter other
 * than the one the agent is configured with now. Model names are not compared:
 * providers report resolved names that differ from configured aliases, and a
 * real limit must still hold. An unknown adapter never counts as a change.
 */
export function limitBelongsToOtherModel(
  agent: Pick<Agent, "adapterType">,
  source: { runnerProfileJson: unknown },
): boolean {
  const sourceAdapter = text(parseObject(parseObject(source.runnerProfileJson).adapterDispatch).adapterType);
  return Boolean(sourceAdapter && agent.adapterType && sourceAdapter !== agent.adapterType);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
