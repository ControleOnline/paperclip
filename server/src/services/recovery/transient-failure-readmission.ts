import { and, desc, eq, gt, or, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { CHAT_CONTROL_RECOVERY_STOP_CODE, CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE } from "../chat-control-recovery-stop.js";
import { AGENT_LIFECYCLE_STOP_REASON, AGENT_PAUSE_STOP_REASON } from "../governance-pause-stop.js";
import { activeIssueLimitAllows, listActiveIssueIdsForAgent, readMaxActiveIssues } from "../heartbeat/active-issue-limit.js";
import { attributeBlock, blockedStatusDetailsSql } from "../interruption-block-release.js";
import { accountableUser } from "../native-runtime/provider-limit-resume.js";
import { readRunCancellation } from "../run-cancellation.js";
import { taskInterruptionPresentation } from "../task-interruption-presentation.js";
import { requestTaskRetry } from "../task-retry.js";

/**
 * ControleOnline fork (paperclip#211): a task parked in `blocked` after its run
 * failed for a transient reason (startup handshake timeout, an agent lifecycle
 * stop or pause, a provider usage limit, the finalization deadline, a lost
 * process) has no person's move left, yet only a manual Retry used to readmit
 * it. This reconciler presses that same Retry itself, paced so it never opens
 * work in a burst: at most one readmission per agent per sweep, only while the
 * agent is available and has a free `maxActiveIssues` slot, and at most
 * MAX_TRANSIENT_READMISSIONS_PER_STREAK times per task per failure streak.
 */
export const TRANSIENT_FAILURE_READMITTED = "transient_failure_readmitted";
/** Activity entry that explains the readmission and is the durable cap ledger. */
export const TRANSIENT_FAILURE_READMITTED_ACTION = "issue.transient_failure_readmitted";
export const TRANSIENT_READMISSION_KEY_PREFIX = "transient-readmission:";
/** Automatic readmissions per task until a run of it succeeds again. */
export const MAX_TRANSIENT_READMISSIONS_PER_STREAK = 3;
/** Minimum spacing between two automatic readmissions of the same task. */
export const TRANSIENT_READMISSION_SPACING_MS = 15 * 60_000;
export const TRANSIENT_READMISSION_MESSAGE =
  "Paperclip readmitted this task automatically: its last run stopped for a temporary reason and nothing else is blocking it.";

export type TransientFailureClass =
  | "startup_handshake_timeout"
  | "agent_lifecycle_stop"
  | "agent_pause"
  | "provider_limit"
  | "finalization_deadline"
  | "process_lost";

export type TransientFailureVerdict =
  | { transient: true; failureClass: TransientFailureClass }
  | { transient: false; reason: "not_a_failure" | "operator_cancelled" | "configuration_incomplete" | "not_transient" };

type ClassifiedRun = {
  status: string;
  errorCode: string | null;
  error: string | null;
  resultJson: Record<string, unknown> | null;
};

const FAILED_RUN_STATUSES = new Set(["failed", "cancelled", "timed_out", "interrupted"]);
const OPERATOR_STOP_CODES = new Set(["operator_interrupted", "operator_cancelled",
  CHAT_CONTROL_RECOVERY_STOP_CODE, CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE]);
const PROVIDER_LIMIT_CODES = new Set(["provider_limit_wait", "provider_quota", "native_provider_usage_limit"]);
const PROCESS_LOST_CODES = new Set(["process_lost", "controller_lease_lost", "server_shutdown_interrupted"]);
const HANDSHAKE_TIMEOUT_TEXT = /startup handshake did not finish/i;
const PROVIDER_LIMIT_TEXT = /quota|rate[ _-]?limit|usage limit|too many requests|\b429\b/i;
const PROCESS_LOST_TEXT = /process (was )?lost|lost (the )?process|process exited unexpectedly/i;

/**
 * paperclip#211: whether a stopped run failed for a reason that settles by
 * itself, so readmitting its task is safe without a person. A stop a person
 * made (operator / board cancel, chat-control stop) and a missing credential
 * (`configuration_incomplete`, handled by #160) are never transient. Anything
 * not positively recognised below is not transient either.
 */
export function classifyTransientRunFailure(run: ClassifiedRun): TransientFailureVerdict {
  if (!FAILED_RUN_STATUSES.has(run.status)) return { transient: false, reason: "not_a_failure" };
  const result = run.resultJson ?? {};
  const cancellation = readRunCancellation(result);
  const cancelledByActorType = result.cancelledByActorType ?? result.interruptedByActorType;
  if (OPERATOR_STOP_CODES.has(run.errorCode ?? "") || cancellation?.source === "operator"
    || cancellation?.initiator.type === "user" || cancelledByActorType === "user" || cancelledByActorType === "board"
    || typeof result.cancelledByUserId === "string") return { transient: false, reason: "operator_cancelled" };
  if (run.errorCode === "configuration_incomplete") return { transient: false, reason: "configuration_incomplete" };
  const error = run.error ?? "";
  const reason = cancellation?.initiator.type === "system" ? cancellation.reason : null;
  if (run.errorCode === "acpx_handshake_timeout" || HANDSHAKE_TIMEOUT_TEXT.test(error))
    return { transient: true, failureClass: "startup_handshake_timeout" };
  if (run.errorCode === "agent_paused" || reason === AGENT_PAUSE_STOP_REASON || error === AGENT_PAUSE_STOP_REASON)
    return { transient: true, failureClass: "agent_pause" };
  if (run.status === "cancelled" && (reason === AGENT_LIFECYCLE_STOP_REASON || error === AGENT_LIFECYCLE_STOP_REASON))
    return { transient: true, failureClass: "agent_lifecycle_stop" };
  if (PROVIDER_LIMIT_CODES.has(run.errorCode ?? "") || (run.errorCode === "acpx_turn_failed" && PROVIDER_LIMIT_TEXT.test(error)))
    return { transient: true, failureClass: "provider_limit" };
  if (run.errorCode === "execution_finalization_deadline_exceeded") return { transient: true, failureClass: "finalization_deadline" };
  if (PROCESS_LOST_CODES.has(run.errorCode ?? "")
    || (run.status === "failed" && !run.errorCode && (!error.trim() || PROCESS_LOST_TEXT.test(error))))
    return { transient: true, failureClass: "process_lost" };
  return { transient: false, reason: "not_transient" };
}

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

type Candidate = {
  id: string; companyId: string; assigneeAgentId: string; priority: string; createdAt: Date;
  issueNumber: number | null; identifier: string | null; projectId: string | null; createdByUserId: string | null;
  runtimeConfig: Record<string, unknown> | null;
};

/** critical > high > medium > low, then the oldest task, then the lowest number. */
export function compareReadmissionOrder(a: Pick<Candidate, "priority" | "createdAt" | "issueNumber">,
  b: Pick<Candidate, "priority" | "createdAt" | "issueNumber">): number {
  const rank = (priority: string) => PRIORITY_RANK[priority] ?? PRIORITY_RANK.medium;
  return rank(a.priority) - rank(b.priority)
    || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    || (a.issueNumber ?? Number.MAX_SAFE_INTEGER) - (b.issueNumber ?? Number.MAX_SAFE_INTEGER);
}

const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : ((value as { rows?: T[] })?.rows ?? []);

/**
 * Blocked, agent-assigned tasks with nothing real holding them: no open
 * blocker, child, question or approval, no credential/owner hold, no unblock
 * step owned by someone else, and no run or wake already working on them
 * (dedupe by task). The assignee must be able to take work right now.
 */
async function listCandidates(db: Db, scope: { companyId?: string }): Promise<Candidate[]> {
  const rows = await db.execute(sql`
    select i.id, i.company_id as "companyId", i.assignee_agent_id as "assigneeAgentId", i.priority,
      i.created_at as "createdAt", i.issue_number as "issueNumber", i.identifier, i.project_id as "projectId",
      i.created_by_user_id as "createdByUserId", a.runtime_config as "runtimeConfig"
    from issues i
    inner join agents a on a.id = i.assignee_agent_id and a.company_id = i.company_id
    inner join companies c on c.id = i.company_id
    where i.status = 'blocked'
      ${scope.companyId ? sql`and i.company_id = ${scope.companyId}` : sql``}
      and i.assignee_agent_id is not null and i.assignee_user_id is null and i.hidden_at is null
      and i.conversation_agent_id is null and coalesce(i.origin_kind, '') <> 'chat_channel'
      and c.status = 'active'
      -- The agent can take work: not paused, in error, terminated or held.
      and a.status in ('idle', 'running')
      and a.lifecycle_state not in ('preparing', 'verifying', 'resuming')
      and jsonb_array_length(a.lifecycle_holds) = 0
      and (i.unblock_descriptor is null or (i.unblock_descriptor->'owner'->>'agentId') = i.assignee_agent_id::text)
      and not exists (select 1 from issue_relations rel inner join issues blocker
        on blocker.id = rel.issue_id and blocker.company_id = rel.company_id
        where rel.company_id = i.company_id and rel.related_issue_id = i.id
          and rel.type = 'blocks' and blocker.status not in ('done', 'cancelled'))
      and not exists (select 1 from issues child where child.company_id = i.company_id and child.parent_id = i.id
        and child.status not in ('done', 'cancelled') and child.hidden_at is null)
      and not exists (select 1 from issue_thread_interactions t where t.company_id = i.company_id
        and t.issue_id = i.id and t.status = 'pending')
      and not exists (select 1 from issue_approvals ia inner join approvals ap on ap.id = ia.approval_id
        where ia.company_id = i.company_id and ia.issue_id = i.id and ap.status = 'pending')
      -- A credential (#160) or owner-proof hold waits on a person; a saved-work
      -- recovery still in flight owns the next step itself.
      and not exists (select 1 from issue_recovery_actions ra where ra.company_id = i.company_id
        and ra.source_issue_id = i.id and ra.status in ('active', 'escalated')
        and (ra.cause in ('configuration_incomplete', 'ownership_owner_unprovable')
          or coalesce(ra.evidence#>>'{systemRecovery,state}', '') in ('scheduled', 'running', 'awaiting_evidence')))
      and not exists (select 1 from heartbeat_runs r where r.company_id = i.company_id
        and (r.context_snapshot->>'issueId') = i.id::text and r.status in ('queued', 'running', 'scheduled_retry'))
      and not exists (select 1 from agent_wakeup_requests w where w.company_id = i.company_id
        and (w.payload->>'issueId') = i.id::text and w.status in ('queued', 'claimed', 'deferred_issue_execution')
        and (w.status <> 'deferred_issue_execution' or w.payload->'taskRetry' is not null
          or w.created_at > now() - interval '5 minutes'))
    order by i.id
    limit 2000`);
  return rowsOf<Candidate>(rows).map(row => ({ ...row, createdAt: new Date(row.createdAt),
    issueNumber: row.issueNumber === null ? null : Number(row.issueNumber) }));
}

/**
 * Tasks that hold one of the agent's `maxActiveIssues` slots: the queue's own
 * active set (in_progress with a live run) plus any open task with a live run
 * of this agent (a todo with a pending run) or a Retry it has not dispatched
 * yet. The last one keeps a readmission from a previous sweep holding its slot
 * until it starts, so a second task never opens beside it.
 */
export async function activeIssueIds(db: Db, companyId: string, agentId: string): Promise<Set<string>> {
  const active = await listActiveIssueIdsForAgent(db, agentId);
  const rows = await db.execute(sql`
    select i.id from issues i
    where i.company_id = ${companyId} and i.assignee_agent_id = ${agentId} and i.status not in ('done', 'cancelled')
      and (exists (select 1 from heartbeat_runs r where r.company_id = i.company_id and r.agent_id = ${agentId}
          and r.status in ('queued', 'running', 'scheduled_retry') and (r.context_snapshot->>'issueId') = i.id::text)
        or exists (select 1 from agent_wakeup_requests w where w.company_id = i.company_id and w.agent_id = ${agentId}
          and w.status in ('queued', 'claimed', 'deferred_issue_execution') and (w.payload->>'issueId') = i.id::text
          and w.payload->'taskRetry'->>'schema' = 'paperclip.task-retry.v1'
          and coalesce(w.payload->'executionWait'->>'reason', '') <> 'retry_authority_denied'))`);
  for (const row of rowsOf<{ id: string }>(rows)) active.add(row.id);
  return active;
}

type Outcome = { readmitted: true; requestId: string } | { readmitted: false; reason: string };

async function readmitCandidate(db: Db, issue: Candidate, now: Date): Promise<Outcome> {
  const [latest] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, issue.companyId),
    or(eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`)))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (!latest || latest.agentId !== issue.assigneeAgentId) return { readmitted: false, reason: "no_own_run" };
  const verdict = classifyTransientRunFailure(latest);
  if (!verdict.transient) return { readmitted: false, reason: verdict.reason };
  // A person who blocked the task decided it; only their move unblocks it.
  const [blockEntry] = await db.select({ actorType: activityLog.actorType, actorId: activityLog.actorId,
    agentId: activityLog.agentId, details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
    blockedStatusDetailsSql(activityLog.details))).orderBy(desc(activityLog.createdAt)).limit(1);
  if (attributeBlock(blockEntry, issue.assigneeAgentId) === "user") return { readmitted: false, reason: "blocked_by_user" };
  // The task view's own verdict: Paperclip owns the failure and Retry is offered.
  const interruption = await taskInterruptionPresentation(db, { id: issue.id, companyId: issue.companyId,
    status: "blocked", assigneeAgentId: issue.assigneeAgentId, projectId: issue.projectId });
  if (!interruption || interruption.responsibility !== "system" || interruption.state !== "failed"
    || !interruption.canRetry || interruption.nextRetryAt !== null || interruption.observedRunId !== latest.id)
    return { readmitted: false, reason: "interruption_not_retryable" };
  // Cap per failure streak: a run of the task that succeeded starts a new streak.
  const [streak] = await db.select({ at: sql<string | null>`max(${heartbeatRuns.finishedAt})` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.status, "succeeded"),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`));
  const streakStart = streak?.at ? new Date(streak.at) : null;
  const previous = await db.select({ createdAt: activityLog.createdAt }).from(activityLog).where(and(
    eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
    eq(activityLog.action, TRANSIENT_FAILURE_READMITTED_ACTION),
    streakStart ? gt(activityLog.createdAt, streakStart) : undefined)).orderBy(desc(activityLog.createdAt));
  if (previous.length >= MAX_TRANSIENT_READMISSIONS_PER_STREAK) return { readmitted: false, reason: "cap_reached" };
  if (previous[0] && now.getTime() - previous[0].createdAt.getTime() < TRANSIENT_READMISSION_SPACING_MS)
    return { readmitted: false, reason: "spaced" };
  const actorId = await accountableUser(db, latest) ?? issue.createdByUserId;
  if (!actorId) return { readmitted: false, reason: "no_accountable_user" };
  try {
    // The same admission a person's Retry uses: one deferred task_retry wake
    // keyed by the failed run, every Retry gate kept, the block lifted once
    // the successor run exists.
    const receipt = await requestTaskRetry({ db, companyId: issue.companyId, issueId: issue.id, actorId,
      actorSource: actorId === "local-board" ? "local_implicit" : "session",
      idempotencyKey: `${TRANSIENT_READMISSION_KEY_PREFIX}${latest.id}`, observedRunId: latest.id,
      initiatedBy: TRANSIENT_FAILURE_READMITTED });
    if (!receipt.accepted || !receipt.requestId) return { readmitted: false, reason: "retry_stale" };
    await logActivity(db, { companyId: issue.companyId, actorType: "system", actorId: "transient-failure-readmission",
      agentId: issue.assigneeAgentId, runId: latest.id, action: TRANSIENT_FAILURE_READMITTED_ACTION,
      entityType: "issue", entityId: issue.id,
      details: { identifier: issue.identifier, message: TRANSIENT_READMISSION_MESSAGE, failureClass: verdict.failureClass,
        sourceRunId: latest.id, requestId: receipt.requestId, attempt: previous.length + 1,
        maxAttempts: MAX_TRANSIENT_READMISSIONS_PER_STREAK, onBehalfOfUserId: actorId } });
    return { readmitted: true, requestId: receipt.requestId };
  } catch (error) {
    // Retry admission refused it; the visible Retry stays for a person.
    if (!(error instanceof HttpError)) throw error;
    logger.info({ issueId: issue.id, status: error.status }, "transient-failure readmission left for an explicit Retry");
    return { readmitted: false, reason: "retry_refused" };
  }
}

/**
 * One paced pass of the periodic recovery sweep (paperclip#211). Each agent
 * readmits at most one task per pass, the most urgent eligible one, and only
 * when it has a free slot. The other candidates wait for later passes, so the
 * existing backlog drains one task per agent at a time, with no burst.
 */
export async function readmitTransientFailures(db: Db,
  resume: ((companyId: string, requestId: string) => Promise<unknown>) | null,
  scope: { companyId?: string } = {}, now = new Date()) {
  const readmitted: string[] = [];
  const byAgent = new Map<string, Candidate[]>();
  for (const candidate of await listCandidates(db, scope)) {
    const list = byAgent.get(candidate.assigneeAgentId) ?? [];
    list.push(candidate);
    byAgent.set(candidate.assigneeAgentId, list);
  }
  for (const [agentId, candidates] of byAgent) {
    try {
      candidates.sort(compareReadmissionOrder);
      const { companyId, runtimeConfig } = candidates[0];
      // Automatic readmission never opens work beside an active task: without
      // a configured limit it keeps the one-task-at-a-time default.
      const limit = readMaxActiveIssues(runtimeConfig) ?? 1;
      const active = await activeIssueIds(db, companyId, agentId);
      for (const candidate of candidates) {
        if (!activeIssueLimitAllows(limit, active, candidate.id)) break;
        const outcome = await readmitCandidate(db, candidate, now);
        if (!outcome.readmitted) continue;
        readmitted.push(candidate.id);
        if (resume) await resume(candidate.companyId, outcome.requestId).catch((error: unknown) =>
          logger.warn({ err: error, issueId: candidate.id }, "transient-failure readmission remains queued"));
        break;
      }
    } catch (error) {
      logger.warn({ err: error, agentId }, "transient-failure readmission deferred to the next sweep");
    }
  }
  return { readmitted };
}
