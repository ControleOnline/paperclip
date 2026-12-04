import { describe, expect, it } from "vitest";
import { activeIssueLimitAllows, readMaxActiveIssues } from "./active-issue-limit.js";

describe("readMaxActiveIssues", () => {
  it("is unlimited when the agent does not set it", () => {
    expect(readMaxActiveIssues({ heartbeat: { maxConcurrentRuns: 1 } })).toBeNull();
    expect(readMaxActiveIssues(null)).toBeNull();
    expect(readMaxActiveIssues({ heartbeat: { maxActiveIssues: 0 } })).toBeNull();
  });

  it("reads a positive limit", () => {
    expect(readMaxActiveIssues({ heartbeat: { maxActiveIssues: 1 } })).toBe(1);
    expect(readMaxActiveIssues({ heartbeat: { maxActiveIssues: 2.7 } })).toBe(2);
  });
});

describe("activeIssueLimitAllows", () => {
  const active = new Set(["issue-a"]);

  it("allows everything without a limit", () => {
    expect(activeIssueLimitAllows(null, active, "issue-b")).toBe(true);
  });

  it("keeps working the issue that is already active", () => {
    expect(activeIssueLimitAllows(1, active, "issue-a")).toBe(true);
  });

  it("holds a run for another issue while the agent has one active", () => {
    expect(activeIssueLimitAllows(1, active, "issue-b")).toBe(false);
  });

  it("starts a new issue when the agent has none active", () => {
    expect(activeIssueLimitAllows(1, new Set(), "issue-b")).toBe(true);
  });

  it("does not hold runs that are not tied to an issue", () => {
    expect(activeIssueLimitAllows(1, active, null)).toBe(true);
  });
});
