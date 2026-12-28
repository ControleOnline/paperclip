/**
 * ControleOnline fork (#326): back off automation wakes while the managed
 * GitHub identity is unavailable.
 *
 * When the managed GitHub identity cannot be resolved for a run (no grant,
 * revoked grant, broker 401 — "No managed GitHub identity is available for this
 * run"), every run that needs GitHub ends without progress. Automation sources
 * (plugin pollers, assignment reconcilers, liveness backstops) keep re-waking the
 * same task, and each wake pays a full adapter session for a guaranteed no-op.
 *
 * A run is classified as `github_identity_unavailable` when its run identity
 * context recorded a GitHub summary with `status: "unavailable"` (written by the
 * runtime credential broker and by the tool gateway) and never an available one.
 *
 * While the newest runs of the same (agent, issue) carry that classification,
 * automation wakes are held back for an exponential window anchored at the last
 * run's finish. The backoff clears as soon as something changes:
 *   - new issue input (status/comment/document activity) after the last run;
 *   - a GitHub connection or grant change in the company after the last run;
 *   - the backoff window expiring.
 * Explicit human wakes (comments, mentions, explicit resume, fresh session) and
 * blocker-resolution wakes are never delayed.
 */

export const GITHUB_IDENTITY_UNAVAILABLE_FAILURE = "github_identity_unavailable";

/** Skip reason stored on the wakeup request that was held back. */
export const GITHUB_IDENTITY_WAKE_BACKOFF_REASON = "github_identity_wake_backoff";

/** Activity action recorded once per outage streak to surface it on the board. */
export const GITHUB_IDENTITY_UNAVAILABLE_ACTIVITY_ACTION = "issue.github_identity_unavailable";

/** First window after one identity-failed run; doubles per additional failed run. */
export const GITHUB_IDENTITY_BACKOFF_BASE_MS = 10 * 60_000;

/** Upper bound for the exponential window. */
export const GITHUB_IDENTITY_BACKOFF_MAX_MS = 4 * 60 * 60_000;

/** Wake reasons that announce a resolved dependency; never delayed. */
export const GITHUB_IDENTITY_BACKOFF_EXEMPT_REASONS: ReadonlySet<string> = new Set([
  "issue_blockers_resolved",
  "issue_blocker_stalled",
  "task_wide_blocker_bound",
]);

export interface GitHubIdentityBackoffCandidateInput {
  source: string | null;
  reason: string | null;
  wakeCommentId: string | null;
  requestedByActorType?: "user" | "agent" | "system" | null;
  forceFreshSession: boolean;
  hasExplicitResume: boolean;
}

/** Only automation wakes without human or blocker-resolution intent are candidates. */
export function isGitHubIdentityBackoffCandidate(input: GitHubIdentityBackoffCandidateInput): boolean {
  if (input.source !== "automation") return false;
  if (input.requestedByActorType === "user") return false;
  if (input.forceFreshSession || input.hasExplicitResume) return false;
  if (input.wakeCommentId && input.requestedByActorType !== "agent") return false;
  if (input.reason && GITHUB_IDENTITY_BACKOFF_EXEMPT_REASONS.has(input.reason)) return false;
  return true;
}

export type RunGitHubSummaryStatus = "available" | "absent" | "unavailable" | null | undefined;

/**
 * Classify one run from all GitHub summaries its identity contexts recorded.
 * A single available summary means GitHub worked at some point in the run.
 */
export function classifyRunGitHubIdentity(statuses: readonly RunGitHubSummaryStatus[]): typeof GITHUB_IDENTITY_UNAVAILABLE_FAILURE | null {
  if (statuses.includes("available")) return null;
  return statuses.includes("unavailable") ? GITHUB_IDENTITY_UNAVAILABLE_FAILURE : null;
}

export interface GitHubIdentityRunSample {
  id: string;
  finishedAt: Date | null;
  githubIdentityUnavailable: boolean;
}

export interface GitHubIdentityWakeBackoffInput {
  now: Date;
  /** Terminal runs for the same (agent, issue), newest finish first. */
  recentTerminalRuns: GitHubIdentityRunSample[];
  /** New issue input landed after the newest run finished. */
  hasNewIssueInputSinceLastRun: boolean;
  /** Newest GitHub connection/grant change for the company, if any. */
  latestIdentityChangeAt: Date | null;
}

export type GitHubIdentityWakeBackoffDecision =
  | { blocked: false; failedStreak: number }
  | {
      blocked: true;
      failedStreak: number;
      backoffMs: number;
      lastRunFinishedAt: Date;
      nextAllowedAt: Date;
    };

export function computeGitHubIdentityBackoffMs(failedStreak: number): number {
  const doublings = Math.max(0, failedStreak - 1);
  return Math.min(GITHUB_IDENTITY_BACKOFF_BASE_MS * 2 ** Math.min(doublings, 16), GITHUB_IDENTITY_BACKOFF_MAX_MS);
}

export function evaluateGitHubIdentityWakeBackoff(input: GitHubIdentityWakeBackoffInput): GitHubIdentityWakeBackoffDecision {
  let failedStreak = 0;
  for (const run of input.recentTerminalRuns) {
    if (!run.finishedAt || !run.githubIdentityUnavailable) break;
    failedStreak += 1;
  }
  const lastRunFinishedAt = input.recentTerminalRuns[0]?.finishedAt;
  if (failedStreak === 0 || !lastRunFinishedAt) return { blocked: false, failedStreak };
  if (input.hasNewIssueInputSinceLastRun) return { blocked: false, failedStreak };
  if (input.latestIdentityChangeAt && input.latestIdentityChangeAt.getTime() > lastRunFinishedAt.getTime()) {
    return { blocked: false, failedStreak };
  }
  const backoffMs = computeGitHubIdentityBackoffMs(failedStreak);
  const nextAllowedAt = new Date(lastRunFinishedAt.getTime() + backoffMs);
  if (input.now.getTime() >= nextAllowedAt.getTime()) return { blocked: false, failedStreak };
  return { blocked: true, failedStreak, backoffMs, lastRunFinishedAt, nextAllowedAt };
}
