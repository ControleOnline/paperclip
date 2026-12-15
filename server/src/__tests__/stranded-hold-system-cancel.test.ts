import { describe, expect, it } from "vitest";
import {
  STRANDED_KIND,
  strandedHoldContinuesAutomatically,
  strandedRunStoppedBySystem,
  type StrandedHoldRun,
} from "../services/recovery/stranded-hold-continuation.js";

const HOUR = 60 * 60_000;
const now = new Date("2026-12-15T00:00:00.000Z");
const hold = { kind: STRANDED_KIND, ownerType: "board" };

function run(patch: Partial<StrandedHoldRun> = {}): StrandedHoldRun {
  return {
    agentId: "agent-a",
    status: "cancelled",
    errorCode: "cancelled",
    error: "Agent lifecycle stop requested",
    finishedAt: new Date(now.getTime() - 48 * HOUR),
    executionRecovery: null,
    cancellation: { source: "control_plane", initiator: { type: "system" } },
    ...patch,
  };
}

describe("stranded hold continuation after a system stop (#211)", () => {
  it("continues a hold whose run the control plane stopped, past the 24 hour window", () => {
    expect(strandedHoldContinuesAutomatically(hold, run(), "agent-a", now)).toBe(true);
  });

  it("continues a run cancelled by an agent pause or a lost controller lease", () => {
    expect(strandedHoldContinuesAutomatically(hold, run({ errorCode: "agent_paused" }), "agent-a", now)).toBe(true);
    expect(strandedHoldContinuesAutomatically(hold,
      run({ cancellation: { source: "controller_lease", initiator: { type: "system" } } }), "agent-a", now)).toBe(true);
  });

  it("continues for the agent the task was routed to after the stop", () => {
    expect(strandedHoldContinuesAutomatically(hold, run(), "agent-b", now)).toBe(true);
  });

  it("keeps a person's cancel as a person's decision", () => {
    expect(strandedRunStoppedBySystem(run({ cancellation: { source: "control_plane", initiator: { type: "user" } } }))).toBe(false);
    expect(strandedRunStoppedBySystem(run({ errorCode: "operator_cancelled" }))).toBe(false);
    expect(strandedRunStoppedBySystem(run({ cancellation: null }))).toBe(false);
    expect(strandedHoldContinuesAutomatically(hold,
      run({ cancellation: { source: "control_plane", initiator: { type: "user" } } }), "agent-a", now)).toBe(false);
  });

  it("stops at the stale-block window", () => {
    expect(strandedHoldContinuesAutomatically(hold, run({ finishedAt: new Date(now.getTime() - 8 * 24 * HOUR) }), "agent-a", now))
      .toBe(false);
  });

  it("leaves other holds and failures to the existing rule", () => {
    expect(strandedHoldContinuesAutomatically({ kind: STRANDED_KIND, ownerType: "agent" }, run(), "agent-a", now)).toBe(false);
    expect(strandedRunStoppedBySystem(run({ status: "failed", errorCode: "acpx_turn_failed" }))).toBe(false);
  });
});
