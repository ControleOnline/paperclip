import { describe, expect, it } from "vitest";
import {
  GITHUB_IDENTITY_BACKOFF_BASE_MS,
  GITHUB_IDENTITY_BACKOFF_MAX_MS,
  GITHUB_IDENTITY_UNAVAILABLE_FAILURE,
  classifyRunGitHubIdentity,
  computeGitHubIdentityBackoffMs,
  evaluateGitHubIdentityWakeBackoff,
  isGitHubIdentityBackoffCandidate,
} from "../services/github-identity-wake-backoff.ts";

const NOW = new Date("2026-12-27T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

function run(id: string, finishedMinutesAgo: number, githubIdentityUnavailable = true) {
  return { id, finishedAt: minutesAgo(finishedMinutesAgo), githubIdentityUnavailable };
}

describe("isGitHubIdentityBackoffCandidate", () => {
  const automation = {
    source: "automation",
    reason: "issue_assigned",
    wakeCommentId: null,
    requestedByActorType: "system" as const,
    forceFreshSession: false,
    hasExplicitResume: false,
  };

  it("applies to automation wakes", () => {
    expect(isGitHubIdentityBackoffCandidate(automation)).toBe(true);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, reason: "github_issue_imported" })).toBe(true);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, reason: null })).toBe(true);
  });

  it("never delays human comment or mention wakes", () => {
    expect(isGitHubIdentityBackoffCandidate({ ...automation, wakeCommentId: "c1", requestedByActorType: "user" })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, wakeCommentId: "c1", requestedByActorType: null })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, source: "on_demand", requestedByActorType: "user" })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, requestedByActorType: "user" })).toBe(false);
  });

  it("never delays blocker-resolution wakes", () => {
    expect(isGitHubIdentityBackoffCandidate({ ...automation, reason: "issue_blockers_resolved" })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, reason: "issue_blocker_stalled" })).toBe(false);
  });

  it("ignores non-automation sources and explicit operator escalations", () => {
    expect(isGitHubIdentityBackoffCandidate({ ...automation, source: "assignment" })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, source: "timer" })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, forceFreshSession: true })).toBe(false);
    expect(isGitHubIdentityBackoffCandidate({ ...automation, hasExplicitResume: true })).toBe(false);
  });

  it("keeps agent-authored comment wakes in the backoff class", () => {
    expect(isGitHubIdentityBackoffCandidate({ ...automation, wakeCommentId: "c1", requestedByActorType: "agent" })).toBe(true);
  });
});

describe("classifyRunGitHubIdentity", () => {
  it("classifies runs whose only GitHub summaries are unavailable", () => {
    expect(classifyRunGitHubIdentity(["unavailable"])).toBe(GITHUB_IDENTITY_UNAVAILABLE_FAILURE);
    expect(classifyRunGitHubIdentity([null, "unavailable"])).toBe(GITHUB_IDENTITY_UNAVAILABLE_FAILURE);
  });

  it("does not classify runs that had GitHub access or never needed it", () => {
    expect(classifyRunGitHubIdentity(["unavailable", "available"])).toBeNull();
    expect(classifyRunGitHubIdentity(["absent"])).toBeNull();
    expect(classifyRunGitHubIdentity([])).toBeNull();
  });
});

describe("computeGitHubIdentityBackoffMs", () => {
  it("doubles per failed run and caps", () => {
    expect(computeGitHubIdentityBackoffMs(1)).toBe(GITHUB_IDENTITY_BACKOFF_BASE_MS);
    expect(computeGitHubIdentityBackoffMs(2)).toBe(GITHUB_IDENTITY_BACKOFF_BASE_MS * 2);
    expect(computeGitHubIdentityBackoffMs(3)).toBe(GITHUB_IDENTITY_BACKOFF_BASE_MS * 4);
    expect(computeGitHubIdentityBackoffMs(500)).toBe(GITHUB_IDENTITY_BACKOFF_MAX_MS);
  });
});

describe("evaluateGitHubIdentityWakeBackoff", () => {
  const base = { now: NOW, hasNewIssueInputSinceLastRun: false, latestIdentityChangeAt: null };

  it("skips an automation wake while the backoff is active after one identity failure", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({ ...base, recentTerminalRuns: [run("r1", 2)] });
    expect(decision).toMatchObject({ blocked: true, failedStreak: 1, backoffMs: GITHUB_IDENTITY_BACKOFF_BASE_MS });
    if (decision.blocked) expect(decision.nextAllowedAt.toISOString()).toBe(new Date(minutesAgo(2).getTime() + GITHUB_IDENTITY_BACKOFF_BASE_MS).toISOString());
  });

  it("grows the window with consecutive identity failures", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({
      ...base,
      recentTerminalRuns: [run("r3", 15), run("r2", 40), run("r1", 60), run("r0", 70, false)],
    });
    expect(decision).toMatchObject({ blocked: true, failedStreak: 3, backoffMs: GITHUB_IDENTITY_BACKOFF_BASE_MS * 4 });
  });

  it("lets the wake run once the window expires", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({ ...base, recentTerminalRuns: [run("r1", 11)] });
    expect(decision).toEqual({ blocked: false, failedStreak: 1 });
  });

  it("does nothing when the latest run did not fail on the GitHub identity", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({ ...base, recentTerminalRuns: [run("r2", 1, false), run("r1", 5)] });
    expect(decision).toEqual({ blocked: false, failedStreak: 0 });
    expect(evaluateGitHubIdentityWakeBackoff({ ...base, recentTerminalRuns: [] })).toEqual({ blocked: false, failedStreak: 0 });
  });

  it("clears when the GitHub grant or connection changes after the last run", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({
      ...base,
      recentTerminalRuns: [run("r1", 5)],
      latestIdentityChangeAt: minutesAgo(1),
    });
    expect(decision).toEqual({ blocked: false, failedStreak: 1 });
  });

  it("keeps blocking when the grant change predates the failed run", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({
      ...base,
      recentTerminalRuns: [run("r1", 5)],
      latestIdentityChangeAt: minutesAgo(30),
    });
    expect(decision.blocked).toBe(true);
  });

  it("clears when the issue received new input after the last run", () => {
    const decision = evaluateGitHubIdentityWakeBackoff({
      ...base,
      recentTerminalRuns: [run("r1", 5)],
      hasNewIssueInputSinceLastRun: true,
    });
    expect(decision).toEqual({ blocked: false, failedStreak: 1 });
  });
});
