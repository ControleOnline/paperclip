import { describe, expect, it } from "vitest";
import {
  ADAPTER_CHANGED_RETRY_REASON,
  AdapterChangedDuringStartupError,
  adapterChangedRetryWake,
  failureSupersededByAdapterChange,
} from "../services/adapter-changed-startup.js";

describe("adapter changed during startup (agents-brain-community#532)", () => {
  it("keeps the historical message and names both adapters", () => {
    const err = new AdapterChangedDuringStartupError("gemini_local", "opencode_local");
    expect(err.message).toBe("Agent adapter changed during startup; start a new turn with the updated agent.");
    expect(err.code).toBe("adapter_changed_during_startup");
    expect([err.claimedAdapter, err.currentAdapter]).toEqual(["gemini_local", "opencode_local"]);
  });

  it("wakes the run's task once on the current adapter", () => {
    const wake = adapterChangedRetryWake({ id: "run-1", contextSnapshot: { issueId: "issue-1", wakeReason: "issue_assigned" } },
      { claimed: "gemini_local", current: "opencode_local" });
    expect(wake).toMatchObject({
      reason: ADAPTER_CHANGED_RETRY_REASON,
      idempotencyKey: "adapter_changed_retry:run-1",
      payload: { issueId: "issue-1", previousRunId: "run-1", previousAdapter: "gemini_local", adapter: "opencode_local" },
      contextSnapshot: { issueId: "issue-1", wakeReason: ADAPTER_CHANGED_RETRY_REASON, forceFreshSession: true },
    });
  });

  it("does not wake again when the run already was the retry, or has no task", () => {
    const swap = { claimed: "gemini_local", current: "opencode_local" };
    expect(adapterChangedRetryWake({ id: "run-2", contextSnapshot: { issueId: "issue-1", wakeReason: ADAPTER_CHANGED_RETRY_REASON } }, swap)).toBeNull();
    expect(adapterChangedRetryWake({ id: "run-3", contextSnapshot: {} }, swap)).toBeNull();
    expect(adapterChangedRetryWake({ id: "run-4", contextSnapshot: null }, swap)).toBeNull();
  });

  it("treats only a failure of a replaced adapter as superseded", () => {
    const run = (adapterType: string | null, error = "boom") => ({ error,
      runnerProfileJson: adapterType ? { adapterDispatch: { adapterType } } : null });
    expect(failureSupersededByAdapterChange(run("gemini_local"), "opencode_local")).toBe(true);
    expect(failureSupersededByAdapterChange(run(null, "Agent adapter changed during startup; start a new turn with the updated agent."), "opencode_local")).toBe(true);
    expect(failureSupersededByAdapterChange(run("opencode_local"), "opencode_local")).toBe(false);
    expect(failureSupersededByAdapterChange(run(null), "opencode_local")).toBe(false);
  });
});
