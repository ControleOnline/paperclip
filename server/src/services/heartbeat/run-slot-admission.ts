import { agents, heartbeatRuns, pluginConfig, plugins, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, asc, eq, notInArray, sql } from "drizzle-orm";
import { logger } from "../../middleware/logger.js";
import { maxConcurrentRunsSql, outsideInstanceRunLimitSql, pausesOtherAgentsSql } from "./timer-policy.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

/**
 * An agent marked `pausesOtherAgents` (incident response) is running: every
 * other agent of the company waits, its runs stay queued and start once the
 * last of those runs ends. Runs already going when it started finish normally.
 * Queue projections show the hold as cause `held_by_pausing_agent_run`.
 */
export class HeldByPausingAgentRun extends AgentRunSlotsFull {
  constructor(agentId: string, readonly pausingRunId: string, readonly pausingAgentId: string) {
    super(agentId, 0, 0);
    this.message = "Another agent of the company is running with the other agents paused.";
    this.name = "HeldByPausingAgentRun";
  }
}

export interface PausingAgentRun {
  runId: string;
  agentId: string;
  agentName: string;
}

/**
 * The company's oldest running run of an agent that pauses the others, if any.
 * Admission holds every other agent on it; the execution projection names it.
 */
export async function findPausingAgentRun(
  tx: Pick<Db, "select">,
  companyId: string,
  excludeRunIds: string[] = [],
): Promise<PausingAgentRun | null> {
  const [pausing] = await tx.select({ runId: heartbeatRuns.id, agentId: heartbeatRuns.agentId, agentName: agents.name })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "running"),
      excludeRunIds.length ? notInArray(heartbeatRuns.id, excludeRunIds) : undefined, sql`${pausesOtherAgentsSql()}`))
    .orderBy(asc(heartbeatRuns.startedAt), asc(heartbeatRuns.id))
    .limit(1);
  return pausing?.runId ? { runId: pausing.runId, agentId: pausing.agentId, agentName: pausing.agentName ?? "" } : null;
}

const loggedHolds = new Map<string, string>();
const MAX_LOGGED_HOLDS = 1_000;

/**
 * Logs a run held by an agent that pauses the others once per run and pausing
 * run: dispatch retries the claim every pass, the hold itself does not change.
 * Ids only, no run context. Other slot refusals are not logged.
 */
export function logHeldByPausingAgentRun(error: unknown, run: Pick<ClaimingRun, "id" | "companyId" | "agentId">): boolean {
  if (!(error instanceof HeldByPausingAgentRun)) return false;
  if (loggedHolds.get(run.id) === error.pausingRunId) return false;
  if (loggedHolds.size >= MAX_LOGGED_HOLDS) loggedHolds.clear();
  loggedHolds.set(run.id, error.pausingRunId);
  logger.info({ runId: run.id, agentId: run.agentId, companyId: run.companyId, reason: "held_by_pausing_agent_run",
    pausingRunId: error.pausingRunId, pausingAgentId: error.pausingAgentId },
  "queued run held: another agent of the company is running with the other agents paused");
  return true;
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
    notInArray(heartbeatRuns.id, replaced)));
  const [agent] = await tx.select({
    limit: maxConcurrentRunsSql(), outsideHostLimit: outsideInstanceRunLimitSql(), pausesOthers: pausesOtherAgentsSql(),
  }).from(agents).where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
  if (agent.pausesOthers !== true) {
    // Incident mode: while an agent that pauses the others runs, no other
    // agent of the company starts, including agents outside the instance limit.
    const pausing = await findPausingAgentRun(tx, run.companyId, replaced);
    if (pausing) throw new HeldByPausingAgentRun(run.agentId, pausing.runId, pausing.agentId);
  }
  const hostLimit = await configuredInstanceMaxConcurrentRuns(tx, run.companyId);
  if (hostLimit === null) return;
  // An agent outside the instance limit (an incident responder, the board
  // supervisor) starts at once and its runs leave the others' slots alone.
  // Pausing the others implies it: an incident responder never waits for a slot.
  if (agent.outsideHostLimit === true || agent.pausesOthers === true) return;
  const [hostRunning] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(eq(heartbeatRuns.status, "running"), notInArray(heartbeatRuns.id, replaced),
      sql`not (${outsideInstanceRunLimitSql()} or ${pausesOtherAgentsSql()})`));
  const hostCount = Number(hostRunning?.count ?? 0);
  if (hostCount >= hostLimit) throw new AgentRunSlotsFull(run.agentId, hostCount, hostLimit);
}

export function parseConfiguredMaxWorking(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 50 ? value : null;
}

/**
 * #203: the GitHub Issues plugin panel field Admission -> Simultaneous tasks
 * (`admission.maxWorking`) is the live instance run limit for that company.
 * It is read from plugin_config on every run-slot admission, so saving the
 * field applies immediately with no restart and no hidden env bottleneck.
 * `PAPERCLIP_MAX_CONCURRENT_RUNS` is only a fallback when the field is absent.
 */
export async function configuredInstanceMaxConcurrentRuns(
  tx: Pick<Db, "select">,
  companyId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number | null> {
  const [row] = await tx.select({ configJson: pluginConfig.configJson }).from(pluginConfig)
    .innerJoin(plugins, eq(plugins.id, pluginConfig.pluginId))
    .where(and(eq(pluginConfig.companyId, companyId), eq(plugins.pluginKey, "paperclip.github-issues")));
  const config = row?.configJson as Record<string, unknown> | undefined;
  const admission = config?.admission && typeof config.admission === "object" && !Array.isArray(config.admission)
    ? config.admission as Record<string, unknown>
    : undefined;
  return parseConfiguredMaxWorking(admission?.maxWorking) ?? instanceMaxConcurrentRuns(env);
}

/**
 * Runs this instance executes at once across all agents and companies, from
 * `PAPERCLIP_MAX_CONCURRENT_RUNS`; unset, zero or invalid means no host limit.
 * A small host (memory-bound local CLIs) sets it so concurrent agents queue
 * instead of all starting and timing out together. A run left out stays queued
 * and starts on its agent's next dispatch, like a full per-agent slot.
 * Agents with `runtimeConfig.heartbeat.outsideInstanceRunLimit` or
 * `pausesOtherAgents` neither wait for this limit nor count against it.
 */
export function instanceMaxConcurrentRuns(env: NodeJS.ProcessEnv = process.env): number | null {
  // parseInt would read "2.5" or "2abc" as 2; accept digits only.
  const raw = env.PAPERCLIP_MAX_CONCURRENT_RUNS?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
