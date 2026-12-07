import { describe, expect, it } from "vitest";
import { defaultReviewerAgentId, withDefaultReviewer } from "./default-execution-policy";

describe("default execution policy (#37)", () => {
  it("builds a review stage for the chosen agent and reads it back", () => {
    const policy = withDefaultReviewer(null, "cto");
    expect(policy?.stages).toEqual([{ type: "review", approvalsNeeded: 1, participants: [{ type: "agent", agentId: "cto", userId: null }] }]);
    expect(defaultReviewerAgentId(policy)).toBe("cto");
  });

  it("clears the default when no reviewer is left and keeps other stages", () => {
    expect(withDefaultReviewer(withDefaultReviewer(null, "cto"), null)).toBeNull();
    const withApproval = { mode: "normal", commentRequired: true, stages: [{ id: "a", type: "approval", approvalsNeeded: 1, participants: [{ id: "p", type: "user", agentId: null, userId: "u" }] }] } as never;
    const next = withDefaultReviewer(withApproval, "dev");
    expect(next?.stages.map((stage) => stage.type)).toEqual(["review", "approval"]);
    expect(defaultReviewerAgentId(withDefaultReviewer(next, null))).toBeNull();
  });
});
