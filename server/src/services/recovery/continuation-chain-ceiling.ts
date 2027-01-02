import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agentWakeupRequests, issueRecoveryActions, type Db } from "@paperclipai/db";
import { ISSUE_PROGRESS_ACTIVITY_ACTIONS } from "../issue-rewake-throttle.js";

/**
 * Per-issue, per-agent ceiling on automatic failure-chain resets (#197).
 *
 * A failed run first gets its bounded transient retries. When those are spent,
 * the fresh-continuation fallback records a continuation that the
 * execution-continuation worker delivers as `issue_recovery_action_restored`.
 * That continuation starts a new run with a fresh retry budget, so an agent
 * that can never succeed (an invalid provider key, for example) loops forever:
 * production saw 195 failed, zero-token runs on one issue in 33 hours, about
 * three runs per 30 minutes, which neither the per-task hourly cap nor the
 * company-wide automatic-run brake ever reaches.
 *
 * A reset counts when the chain that preceded it (the runs between the previous
 * reset and this one) left no issue-visible progress by the agent. After
 * `AUTOMATIC_CONTINUATION_CHAIN_CEILING` such resets in a row inside the
 * window, the next automatic continuation is refused and the task stays in the
 * existing "automatic recovery stopped" blocked state for a person.
 *
 * Mirrors issue-rewake-throttle.ts: fresh human activity (a comment or any
 * other person's action on the task, a person's wake such as Retry, or a change
 * to the agent's configuration) starts the count again, and a chain that
 * produced issue progress breaks the streak.
 */

/**
 * Failed chain resets in a row before automatic continuation stops. Three gives
 * a flaky provider room to recover (each chain already includes its own
 * transient retries, so this is about nine runs) while still stopping a
 * permanent failure within an hour or two instead of never.
 */
export const AUTOMATIC_CONTINUATION_CHAIN_CEILING = 3;

/**
 * Only resets inside this window count. Six hours matches the rewake throttle's
 * lookback and is far longer than the observed 15-40 minute loop period, so a
 * looping task always reaches the ceiling, while a task that failed a few times
 * days ago starts fresh.
 */
export const AUTOMATIC_CONTINUATION_CHAIN_WINDOW_MS = 6 * 60 * 60_000;

/** Reason recorded on the refused continuation (fresh-continuation check marker and activity). */
export const AUTOMATIC_CONTINUATION_CEILING_REASON = "automatic_continuation_ceiling" as const;

/** Activity written once per engagement so an operator sees why the task stays blocked. */
export const AUTOMATIC_CONTINUATION_CEILING_ACTION = "issue.automatic_continuation_capped" as const;

export type AutomaticContinuationCeilingInput = {
  now: Date;
  /** When earlier automatic continuations of this task for this agent were recorded. */
  resets: Date[];
  /** When the agent left issue-visible progress on the task. */
  progress: Date[];
  /** Latest fresh human activity on the task or the agent, if any. */
  humanAt: Date | null;
};

export type AutomaticContinuationCeilingDecision = {
  engaged: boolean;
  /** Consecutive automatic resets whose preceding chain failed with no progress. */
  failedResets: number;
  /** Lower bound the count was taken from (window start or the latest human activity). */
  since: Date;
};

export function evaluateAutomaticContinuationCeiling(input: AutomaticContinuationCeilingInput): AutomaticContinuationCeilingDecision {
  const windowStart = input.now.getTime() - AUTOMATIC_CONTINUATION_CHAIN_WINDOW_MS;
  const since = Math.max(windowStart, input.humanAt?.getTime() ?? Number.NEGATIVE_INFINITY);
  const resets = input.resets.map(at => at.getTime()).filter(at => Number.isFinite(at) && at > since && at <= input.now.getTime())
    .sort((a, b) => a - b);
  const progress = input.progress.map(at => at.getTime()).filter(at => Number.isFinite(at) && at > since);
  const progressed = (from: number, to: number) => progress.some(at => at > from && at <= to);
  const decision = (failedResets: number) => ({ engaged: failedResets >= AUTOMATIC_CONTINUATION_CHAIN_CEILING, failedResets,
    since: new Date(since) });
  // The chain that is ending now (since the latest reset) made progress: it is
  // not a failed chain, so nothing before it counts either.
  if (!resets.length || progressed(resets.at(-1)!, input.now.getTime())) return decision(0);
  let failedResets = 0;
  for (let index = resets.length - 1; index >= 0; index -= 1) {
    const chainStart = index > 0 ? resets[index - 1]! : since;
    if (progressed(chainStart, resets[index]!)) break;
    failedResets += 1;
  }
  return decision(failedResets);
}

/** Reads the facts for one task and agent, under the caller's transaction. */
export async function readAutomaticContinuationCeiling(db: Db, input: { companyId: string; issueId: string; agentId: string; now: Date }) {
  const { companyId, issueId, agentId, now } = input;
  const windowStart = new Date(now.getTime() - AUTOMATIC_CONTINUATION_CHAIN_WINDOW_MS);
  const [resets, progress, humanActivity, humanWake, configChange] = await Promise.all([
    db.select({ recordedAt: sql<string>`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}'` })
      .from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.returnOwnerAgentId, agentId),
        sql`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}' > ${windowStart.toISOString()}`)).limit(64),
    db.select({ at: activityLog.createdAt }).from(activityLog).where(and(eq(activityLog.companyId, companyId),
      eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId), eq(activityLog.actorType, "agent"),
      eq(activityLog.agentId, agentId), inArray(activityLog.action, ISSUE_PROGRESS_ACTIVITY_ACTIONS),
      gt(activityLog.createdAt, windowStart))).limit(256),
    db.select({ at: sql<Date | null>`max(${activityLog.createdAt})` }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      eq(activityLog.actorType, "user"), gt(activityLog.createdAt, windowStart))),
    db.select({ at: sql<Date | null>`max(${agentWakeupRequests.createdAt})` }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.requestedByActorType, "user"),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`, gt(agentWakeupRequests.createdAt, windowStart))),
    db.select({ at: sql<Date | null>`max(${agentConfigRevisions.createdAt})` }).from(agentConfigRevisions).where(and(
      eq(agentConfigRevisions.companyId, companyId), eq(agentConfigRevisions.agentId, agentId),
      gt(agentConfigRevisions.createdAt, windowStart))),
  ]);
  const human = [humanActivity[0]?.at, humanWake[0]?.at, configChange[0]?.at]
    .map(at => (at ? new Date(at) : null)).filter((at): at is Date => at !== null && Number.isFinite(at.getTime()))
    .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  return evaluateAutomaticContinuationCeiling({ now, humanAt: human,
    resets: resets.map(row => new Date(row.recordedAt)), progress: progress.map(row => row.at) });
}
