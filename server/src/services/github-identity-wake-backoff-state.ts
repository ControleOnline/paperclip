import { and, desc, eq, gt, gte, inArray, or, sql } from "drizzle-orm";
import {
  activityLog,
  connectionGrants,
  heartbeatRuns,
  runIdentityContexts,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  ISSUE_NEW_INPUT_ACTIVITY_ACTIONS,
  ISSUE_REWAKE_LOOKBACK_MS,
  ISSUE_REWAKE_RUN_SAMPLE_LIMIT,
  NATIVE_STATUS_COMMITTER_ACTOR_ID,
} from "./issue-rewake-throttle.js";
import {
  GITHUB_IDENTITY_UNAVAILABLE_ACTIVITY_ACTION,
  classifyRunGitHubIdentity,
  evaluateGitHubIdentityWakeBackoff,
  type GitHubIdentityWakeBackoffDecision,
  type RunGitHubSummaryStatus,
} from "./github-identity-wake-backoff.js";

type Tx = Pick<Db, "select">;

const githubConnectionFilter = or(
  sql`${toolConnections.config}->'sourceTemplateKey' = '"github"'::jsonb`,
  sql`${toolConnections.transportConfig}->'sourceTemplateKey' = '"github"'::jsonb`,
);

/**
 * ControleOnline fork (#326): read the evidence for one (agent, issue) wake and
 * decide whether an automation wake must wait for the GitHub identity backoff.
 * Also reports whether the outage was already surfaced on the board for the
 * current failed streak, so the caller records it only once.
 */
export async function readGitHubIdentityWakeBackoff(
  tx: Tx,
  input: { companyId: string; agentId: string; issueId: string; now: Date },
): Promise<{ decision: GitHubIdentityWakeBackoffDecision; alreadySurfaced: boolean; streakStartedAt: Date | null }> {
  const runs = await tx
    .select({ id: heartbeatRuns.id, finishedAt: heartbeatRuns.finishedAt })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      sql`${heartbeatRuns.finishedAt} is not null`,
      gte(heartbeatRuns.finishedAt, new Date(input.now.getTime() - ISSUE_REWAKE_LOOKBACK_MS)),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
    ))
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(ISSUE_REWAKE_RUN_SAMPLE_LIMIT);
  const lastRunFinishedAt = runs[0]?.finishedAt ?? null;
  if (!lastRunFinishedAt) return { decision: { blocked: false, failedStreak: 0 }, alreadySurfaced: false, streakStartedAt: null };

  const summaries = await tx
    .select({ runId: runIdentityContexts.runId, status: sql<RunGitHubSummaryStatus>`${runIdentityContexts.github}->>'status'` })
    .from(runIdentityContexts)
    .where(and(
      eq(runIdentityContexts.companyId, input.companyId),
      inArray(runIdentityContexts.runId, runs.map((run) => run.id)),
    ));
  const statusesByRun = new Map<string, RunGitHubSummaryStatus[]>();
  for (const row of summaries) statusesByRun.set(row.runId, [...(statusesByRun.get(row.runId) ?? []), row.status]);
  const recentTerminalRuns = runs.map((run) => ({
    id: run.id,
    finishedAt: run.finishedAt,
    githubIdentityUnavailable: classifyRunGitHubIdentity(statusesByRun.get(run.id) ?? []) !== null,
  }));
  if (!recentTerminalRuns[0]?.githubIdentityUnavailable) {
    return { decision: { blocked: false, failedStreak: 0 }, alreadySurfaced: false, streakStartedAt: null };
  }

  const notNativeStatusCommitterActivity = sql`not (${activityLog.actorType} = 'system' and ${activityLog.actorId} = ${NATIVE_STATUS_COMMITTER_ACTOR_ID})`;
  const newInput = await tx
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, input.companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.issueId),
      gt(activityLog.createdAt, lastRunFinishedAt),
      sql`coalesce(${activityLog.details}->>'origin', '') <> 'fast_response'`,
      notNativeStatusCommitterActivity,
      inArray(activityLog.action, ISSUE_NEW_INPUT_ACTIVITY_ACTIONS),
    ))
    .limit(1);

  // Grant rows only change on authorization events (connect, revoke, reauthorize);
  // usage is tracked on gateway sessions. A new GitHub connection also counts.
  const [grantChange] = await tx
    .select({ at: sql<Date | string | null>`max(${connectionGrants.updatedAt})` })
    .from(connectionGrants)
    .innerJoin(toolConnections, eq(toolConnections.id, connectionGrants.connectionId))
    .where(and(eq(connectionGrants.companyId, input.companyId), githubConnectionFilter));
  const [connectionChange] = await tx
    .select({ at: sql<Date | string | null>`max(${toolConnections.createdAt})` })
    .from(toolConnections)
    .where(and(eq(toolConnections.companyId, input.companyId), githubConnectionFilter));
  const changeTimes = [grantChange?.at, connectionChange?.at]
    .filter((value): value is Date | string => value !== null && value !== undefined)
    .map((value) => new Date(value).getTime())
    .filter((value) => Number.isFinite(value));
  const latestIdentityChangeAt = changeTimes.length > 0 ? new Date(Math.max(...changeTimes)) : null;

  const decision = evaluateGitHubIdentityWakeBackoff({
    now: input.now,
    recentTerminalRuns,
    hasNewIssueInputSinceLastRun: newInput.length > 0,
    latestIdentityChangeAt,
  });
  // The streak starts at the oldest consecutive identity-failed run.
  const streakRun = decision.failedStreak > 0 ? recentTerminalRuns[decision.failedStreak - 1] : undefined;
  const streakStartedAt = streakRun?.finishedAt ?? null;
  let alreadySurfaced = false;
  if (decision.blocked && streakStartedAt) {
    const surfaced = await tx
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId),
        eq(activityLog.action, GITHUB_IDENTITY_UNAVAILABLE_ACTIVITY_ACTION),
        eq(activityLog.agentId, input.agentId),
        gte(activityLog.createdAt, streakStartedAt),
      ))
      .limit(1);
    alreadySurfaced = surfaced.length > 0;
  }
  return { decision, alreadySurfaced, streakStartedAt };
}

/**
 * ControleOnline fork (#326): mark the run's identity context when the tool
 * gateway cannot resolve any managed GitHub identity, so the run is classified
 * as github_identity_unavailable. Never downgrades a context that already
 * recorded an available identity. Best effort: classification must not turn a
 * 409 into a 500.
 */
export async function recordRunGitHubIdentityUnavailable(
  db: Pick<Db, "update">,
  input: { companyId: string; identityContextId: string | null | undefined; reason: string },
): Promise<void> {
  if (!input.identityContextId) return;
  await db
    .update(runIdentityContexts)
    .set({ github: { status: "unavailable", reason: input.reason } })
    .where(and(
      eq(runIdentityContexts.id, input.identityContextId),
      eq(runIdentityContexts.companyId, input.companyId),
      sql`coalesce(${runIdentityContexts.github}->>'status', '') <> 'available'`,
    ))
    .catch(() => undefined);
}
