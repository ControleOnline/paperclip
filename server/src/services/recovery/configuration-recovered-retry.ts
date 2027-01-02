import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { activityLog, agents, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { accountableUser } from "../native-runtime/provider-limit-resume.js";
import { requestTaskRetry } from "../task-retry.js";
import { RESTRICTED_WORKSPACE_SOURCE_REASON } from "../workspace-source-restriction.js";
import { activeIssueLimitAllows, readMaxActiveIssues } from "../heartbeat/active-issue-limit.js";
import { activeIssueIds } from "./transient-failure-readmission.js";

/**
 * A run that failed with `configuration_incomplete` (a missing secret, an
 * adapter credential gate, an AI connection the agent cannot use) is
 * escalated to the board with "press Retry". Once the agent's configuration
 * changed after that escalation (the agent, its permissions or a company
 * secret was updated) or the agent completed a run since, the cause the
 * escalation named may be gone, and nothing re-checked it: Paperclip now
 * presses that Retry itself, once per escalation, as the run's accountable
 * user. Retry admission keeps every gate; if the configuration is still
 * incomplete the retried run fails the same gate and the escalation stays
 * (its evidence keeps the marker below, so it is never retried twice).
 */
export const CONFIGURATION_RECOVERED_CAUSE = "configuration_incomplete";
export const CONFIGURATION_RECOVERED_KEY_PREFIX = "configuration-recovered:";
const KINDS = ["configuration_validation", "stranded_assigned_issue"];
const DISPATCHABLE = ["idle", "running"];
/** Agent-scoped changes that can repair a configuration gap. */
const AGENT_REPAIR_ACTIVITY = [
  "agent.updated", "agent.updated_from_join_replay", "agent.config_rolled_back", "agent.error_cleared", "agent.resumed",
  "agent.permissions_updated", "agent.permission_grant_updated", "agent.project_access_added",
  "agent.model_fallback_switched", "agent.model_fallback_restored",
];
/** Company secrets an agent's configuration binds. */
const SECRET_REPAIR_ACTIVITY = ["secret.created", "secret.updated", "secret.rotated"];
/**
 * Gaps owned by the task's workspace, not by the agent's configuration: an
 * agent repair cannot clear them, so they stay with the board.
 */
const WORKSPACE_REASONS = ["workspace_base_ref_unresolved", "shared_realization_unsupported", RESTRICTED_WORKSPACE_SOURCE_REASON];
const PAGE_SIZE = 25;

type Outcome = { requested: true; requestId: string } | { requested: false; reason: string };

async function settle(db: Db, actionId: string, state: Record<string, unknown>) {
  await db.update(issueRecoveryActions).set({
    evidence: sql`coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb) || jsonb_build_object('configurationRecoveredRetry', ${JSON.stringify(state)}::jsonb)`,
    updatedAt: new Date(),
  }).where(and(eq(issueRecoveryActions.id, actionId), sql`${issueRecoveryActions.evidence}->'configurationRecoveredRetry' is null`));
}

/** Whether the agent's configuration was repaired, or it ran successfully, after the escalation. */
async function repairedSince(db: Db, companyId: string, agentId: string, since: Date) {
  const [activity] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), gt(activityLog.createdAt, since),
    or(
      and(eq(activityLog.entityType, "agent"), eq(activityLog.entityId, agentId), inArray(activityLog.action, AGENT_REPAIR_ACTIVITY)),
      inArray(activityLog.action, SECRET_REPAIR_ACTIVITY),
    ))).limit(1);
  if (activity) return true;
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "succeeded"),
    gt(heartbeatRuns.finishedAt, since))).limit(1);
  return Boolean(run);
}

function configurationReason(resultJson: unknown) {
  const result = resultJson && typeof resultJson === "object" ? resultJson as Record<string, unknown> : {};
  const gap = result.configurationIncomplete;
  const reason = gap && typeof gap === "object" ? (gap as Record<string, unknown>).reason : null;
  return typeof reason === "string" ? reason : null;
}

/** Requests the escalated task's Retry once its agent's configuration was repaired. */
export async function requestConfigurationRecoveredRetry(db: Db, input: { companyId: string; actionId: string },
  now = new Date()): Promise<Outcome> {
  const [action] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.id, input.actionId)));
  if (!action || !["active", "escalated"].includes(action.status) || !KINDS.includes(action.kind)
    || action.cause !== CONFIGURATION_RECOVERED_CAUSE || action.ownerType !== "board" || action.evidence?.configurationRecoveredRetry)
    return { requested: false, reason: "not_waiting" };
  const [issue] = await db.select({ id: issues.id, status: issues.status, hiddenAt: issues.hiddenAt,
    assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId }).from(issues)
    .where(and(eq(issues.companyId, action.companyId), eq(issues.id, action.sourceIssueId)));
  if (!issue || issue.status !== "blocked" || issue.hiddenAt || issue.assigneeUserId || !issue.assigneeAgentId)
    return { requested: false, reason: "task_not_blocked" };
  const [agent] = await db.select({ status: agents.status, runtimeConfig: agents.runtimeConfig }).from(agents)
    .where(and(eq(agents.companyId, action.companyId), eq(agents.id, issue.assigneeAgentId)));
  if (!agent || !DISPATCHABLE.includes(agent.status)) return { requested: false, reason: "agent_not_dispatchable" };
  const done = async (reason: string, extra: Record<string, unknown> = {}) => {
    await settle(db, action.id, { state: "not_requested", reason, decidedAt: now.toISOString(), ...extra });
    return { requested: false as const, reason };
  };
  const latestRunId = typeof action.evidence?.latestRunId === "string" ? action.evidence.latestRunId : null;
  if (latestRunId) {
    const [failed] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, action.companyId), eq(heartbeatRuns.id, latestRunId)));
    const reason = configurationReason(failed?.resultJson);
    if (reason && WORKSPACE_REASONS.includes(reason)) return done("workspace_configuration", { configurationReason: reason });
  }
  if (!await repairedSince(db, action.companyId, issue.assigneeAgentId, action.createdAt))
    return { requested: false, reason: "configuration_not_repaired" };
  const [latest] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, action.companyId),
    or(eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`)))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (!latest) return done("no_run");
  // Work already under way for the task needs no Retry.
  if (["queued", "running", "scheduled_retry"].includes(latest.status)) return { requested: false, reason: "task_busy" };
  // ControleOnline fork (paperclip#211): the Retry never opens a task beside
  // the agent's occupied maxActiveIssues slots; a later sweep retries it.
  const limit = readMaxActiveIssues(agent.runtimeConfig) ?? 1;
  if (!activeIssueLimitAllows(limit, await activeIssueIds(db, action.companyId, issue.assigneeAgentId), issue.id))
    return { requested: false, reason: "agent_queue_full" };
  const actorId = await accountableUser(db, latest);
  if (!actorId) return done("no_accountable_user");
  try {
    const receipt = await requestTaskRetry({ db, companyId: action.companyId, issueId: issue.id, actorId,
      actorSource: actorId === "local-board" ? "local_implicit" : "session",
      idempotencyKey: `${CONFIGURATION_RECOVERED_KEY_PREFIX}${action.id}`, observedRunId: latest.id,
      initiatedBy: "configuration_recovered" });
    if (!receipt.accepted || !receipt.requestId) return done("retry_stale");
    await settle(db, action.id, { state: "requested", requestId: receipt.requestId, requestedAt: now.toISOString() });
    return { requested: true, requestId: receipt.requestId };
  } catch (error) {
    // Authority or conversation checks refused it; the visible Retry remains.
    if (!(error instanceof HttpError)) throw error;
    logger.info({ actionId: action.id, status: error.status }, "repaired configuration left for an explicit Retry");
    return done("retry_refused", { status: error.status });
  }
}

/**
 * One bounded, idempotent pass over configuration escalations still waiting
 * on the board. Each Retry is admitted through `resume` when given; a Retry
 * left queued is admitted by the normal wake queue.
 */
export async function retryTasksAfterConfigurationRecovered(db: Db,
  resume: ((companyId: string, requestId: string) => Promise<unknown>) | null,
  scope: { companyId?: string } = {}) {
  const requested: string[] = [];
  let cursor: string | null = null;
  for (;;) {
    const candidates: Array<{ id: string; companyId: string }> = await db.select({
      id: issueRecoveryActions.id, companyId: issueRecoveryActions.companyId,
    }).from(issueRecoveryActions)
      .innerJoin(issues, and(eq(issues.companyId, issueRecoveryActions.companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
      .where(and(
        scope.companyId ? eq(issueRecoveryActions.companyId, scope.companyId) : undefined,
        cursor ? gt(issueRecoveryActions.id, cursor) : undefined,
        inArray(issueRecoveryActions.kind, KINDS), eq(issueRecoveryActions.cause, CONFIGURATION_RECOVERED_CAUSE),
        inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "board"),
        sql`${issueRecoveryActions.evidence}->'configurationRecoveredRetry' is null`,
        eq(issues.status, "blocked"), isNull(issues.hiddenAt),
      )).orderBy(asc(issueRecoveryActions.id)).limit(PAGE_SIZE);
    for (const candidate of candidates) {
      try {
        const outcome = await requestConfigurationRecoveredRetry(db, { companyId: candidate.companyId, actionId: candidate.id });
        if (!outcome.requested) continue;
        requested.push(candidate.id);
        if (resume) await resume(candidate.companyId, outcome.requestId).catch((error: unknown) =>
          logger.warn({ err: error, actionId: candidate.id }, "repaired-configuration Retry remains queued"));
      } catch (error) {
        logger.warn({ err: error, actionId: candidate.id }, "repaired-configuration Retry deferred to the next sweep");
      }
    }
    if (candidates.length < PAGE_SIZE) break;
    cursor = candidates.at(-1)!.id;
  }
  return { requested };
}
