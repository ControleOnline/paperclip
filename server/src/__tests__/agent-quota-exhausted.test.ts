import { describe, expect, it } from "vitest";
import { AGENT_QUOTA_EXHAUSTED_ACTION, agentQuotaExhaustedDetails } from "../services/agent-quota-exhausted.js";

describe("agent quota exhausted activity (#106)", () => {
  it("uses its own action, not the generic invariant violation", () => {
    expect(AGENT_QUOTA_EXHAUSTED_ACTION).toBe("agent.quota_exhausted");
  });

  it("records the adapter and the reported reset time", () => {
    const retryAt = new Date("2026-12-15T03:00:00Z");
    expect(agentQuotaExhaustedDetails({
      adapterType: "claude_local",
      limit: { kind: "quota", retryAt, reported: true },
    })).toEqual({
      adapterType: "claude_local",
      kind: "quota",
      resetAt: "2026-12-15T03:00:00.000Z",
      estimatedResetAt: "2026-12-15T03:00:00.000Z",
      resetReported: true,
    });
  });

  it("leaves resetAt empty when the provider gave no reset time", () => {
    const details = agentQuotaExhaustedDetails({
      adapterType: "gemini_local",
      limit: { kind: "quota", retryAt: new Date("2026-12-15T04:00:00Z"), reported: false },
    });
    expect(details.resetAt).toBeNull();
    expect(details.resetReported).toBe(false);
    expect(details.estimatedResetAt).toBe("2026-12-15T04:00:00.000Z");
  });
});
