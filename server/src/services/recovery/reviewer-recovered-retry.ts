import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { activityLog, agents, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { accountableUser } from "../native-runtime/provider-limit-resume.js";
import { requestTaskRetry } from "../task-retry.js";

/**
 * A review whose reviewer could not run (the agent was in `error` or paused)
 * is escalated to the board with "press Retry". Once that agent is repaired
 * (error cleared, resumed, or a run of it succeeded after the escalation),
 * nothing a person decides remains: Paperclip presses that Retry itself, once
 * per escalation, as the run's accountable user. Retry admission keeps every
 * gate, so this never starts work the user's own Retry could not.
 */
export const REVIEWER_RECOVERED_CAUSE = "execution_review_participant_recovery";
export const REVIEWER_RECOVERED_KEY_PREFIX = "reviewer-recovered:";
const STRANDED_KIND = "stranded_assigned_issue";
const DISPATCHABLE = ["idle", "running"];
const RECOVERY_ACTIVITY = ["agent.error_cleared", "agent.resumed"];
const PAGE_SIZE = 25;

type Outcome = { requested: true; requestId: string } | { requested: false; reason: string };

async function settle(db: Db, actionId: string, state: Record<string, unknown>) {
  await db.update(issueRecoveryActions).set({
    evidence: sql`coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb) || jsonb_build_object('reviewerRecoveredRetry', ${JSON.stringify(state)}::jsonb)`,
    updatedAt: new Date(),
  }).where(and(eq(issueRecoveryActions.id, actionId), sql`${issueRecoveryActions.evidence}->'reviewerRecoveredRetry' is null`));
}

/** Whether the agent was repaired after the escalation was raised. */
async function recoveredSince(db: Db, companyId: string, agentId: string, since: Date) {
  const [activity] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.entityType, "agent"), eq(activityLog.entityId, agentId),
    inArray(activityLog.action, RECOVERY_ACTIVITY), gt(activityLog.createdAt, since))).limit(1);
  if (activity) return true;
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "succeeded"),
    gt(heartbeatRuns.finishedAt, since))).limit(1);
  return Boolean(run);
}

/** Requests the escalated task's Retry once its reviewer is dispatchable again. */
export async function requestReviewerRecoveredRetry(db: Db, input: { companyId: string; actionId: string },
  now = new Date()): Promise<Outcome> {
  const [action] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.id, input.actionId)));
  if (!action || !["active", "escalated"].includes(action.status) || action.kind !== STRANDED_KIND
    || action.cause !== REVIEWER_RECOVERED_CAUSE || action.ownerType !== "board" || action.evidence?.reviewerRecoveredRetry)
    return { requested: false, reason: "not_waiting" };
  const [issue] = await db.select({ id: issues.id, status: issues.status, hiddenAt: issues.hiddenAt,
    assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId }).from(issues)
    .where(and(eq(issues.companyId, action.companyId), eq(issues.id, action.sourceIssueId)));
  if (!issue || issue.status !== "blocked" || issue.hiddenAt || issue.assigneeUserId || !issue.assigneeAgentId)
    return { requested: false, reason: "task_not_blocked" };
  // Retry wakes the assignee; the escalation names the reviewer. Both must run again.
  const agentIds = [...new Set([issue.assigneeAgentId, action.returnOwnerAgentId ?? issue.assigneeAgentId])];
  const rows = await db.select({ id: agents.id, status: agents.status }).from(agents)
    .where(and(eq(agents.companyId, action.companyId), inArray(agents.id, agentIds)));
  if (rows.length !== agentIds.length || rows.some(row => !DISPATCHABLE.includes(row.status)))
    return { requested: false, reason: "reviewer_not_dispatchable" };
  const reviewerId = action.returnOwnerAgentId ?? issue.assigneeAgentId;
  if (!await recoveredSince(db, action.companyId, reviewerId, action.createdAt))
    return { requested: false, reason: "reviewer_not_recovered" };
  const done = async (reason: string, extra: Record<string, unknown> = {}) => {
    await settle(db, action.id, { state: "not_requested", reason, decidedAt: now.toISOString(), ...extra });
    return { requested: false as const, reason };
  };
  const [latest] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, action.companyId),
    or(eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`)))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (!latest) return done("no_run");
  // Work already under way for the task needs no Retry.
  if (["queued", "running", "scheduled_retry"].includes(latest.status)) return { requested: false, reason: "task_busy" };
  const actorId = await accountableUser(db, latest);
  if (!actorId) return done("no_accountable_user");
  try {
    const receipt = await requestTaskRetry({ db, companyId: action.companyId, issueId: issue.id, actorId,
      actorSource: actorId === "local-board" ? "local_implicit" : "session",
      idempotencyKey: `${REVIEWER_RECOVERED_KEY_PREFIX}${action.id}`, observedRunId: latest.id,
      initiatedBy: "reviewer_recovered" });
    if (!receipt.accepted || !receipt.requestId) return done("retry_stale");
    await settle(db, action.id, { state: "requested", requestId: receipt.requestId, requestedAt: now.toISOString() });
    return { requested: true, requestId: receipt.requestId };
  } catch (error) {
    // Authority or conversation checks refused it; the visible Retry remains.
    if (!(error instanceof HttpError)) throw error;
    logger.info({ actionId: action.id, status: error.status }, "recovered reviewer left for an explicit Retry");
    return done("retry_refused", { status: error.status });
  }
}

/**
 * One bounded, idempotent pass over review escalations still waiting on the
 * board. Each Retry is admitted through `resume` when given; a Retry left
 * queued is admitted by the normal wake queue.
 */
export async function retryReviewsAfterReviewerRecovered(db: Db,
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
        eq(issueRecoveryActions.kind, STRANDED_KIND), eq(issueRecoveryActions.cause, REVIEWER_RECOVERED_CAUSE),
        inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "board"),
        sql`${issueRecoveryActions.evidence}->'reviewerRecoveredRetry' is null`,
        eq(issues.status, "blocked"), isNull(issues.hiddenAt),
      )).orderBy(asc(issueRecoveryActions.id)).limit(PAGE_SIZE);
    for (const candidate of candidates) {
      try {
        const outcome = await requestReviewerRecoveredRetry(db, { companyId: candidate.companyId, actionId: candidate.id });
        if (!outcome.requested) continue;
        requested.push(candidate.id);
        if (resume) await resume(candidate.companyId, outcome.requestId).catch((error: unknown) =>
          logger.warn({ err: error, actionId: candidate.id }, "recovered reviewer Retry remains queued"));
      } catch (error) {
        logger.warn({ err: error, actionId: candidate.id }, "recovered reviewer Retry deferred to the next sweep");
      }
    }
    if (candidates.length < PAGE_SIZE) break;
    cursor = candidates.at(-1)!.id;
  }
  return { requested };
}
