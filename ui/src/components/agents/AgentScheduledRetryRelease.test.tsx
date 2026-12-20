import { describe, expect, it } from "vitest";
import { describeRetryReleaseResult, isAgentInactiveForRetryRelease } from "./AgentScheduledRetryRelease";

describe("AgentScheduledRetryRelease helpers (paperclip#170)", () => {
  it("keeps paused or inactive agents disabled: releasing never resumes them", () => {
    expect(isAgentInactiveForRetryRelease({ status: "paused" } as never)).toBe(true);
    expect(isAgentInactiveForRetryRelease({ status: "idle", lifecycleState: "paused" } as never)).toBe(true);
    expect(isAgentInactiveForRetryRelease({ status: "terminated" } as never)).toBe(true);
    expect(isAgentInactiveForRetryRelease({ status: "idle", lifecycleState: "active" } as never)).toBe(false);
  });

  it("summarizes the release outcome", () => {
    expect(describeRetryReleaseResult({ total: 1, promoted: 1, waiting: 0, gateSuppressed: 0, alreadyPromoted: 0, runs: [] }))
      .toBe("1 liberado(s) para a fila");
    expect(describeRetryReleaseResult({ total: 4, promoted: 1, waiting: 1, gateSuppressed: 1, alreadyPromoted: 1, runs: [] }))
      .toBe("1 liberado(s) para a fila, 1 aguardando limpeza, 1 bloqueado(s) por regra, 1 já liberado(s)");
  });
});
