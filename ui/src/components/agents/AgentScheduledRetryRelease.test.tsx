import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "@/i18n";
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
      .toBe("Back in queue: 1");
    expect(describeRetryReleaseResult({ total: 4, promoted: 1, waiting: 1, gateSuppressed: 1, alreadyPromoted: 1, runs: [] }))
      .toBe("Back in queue: 1 · Waiting for cleanup: 1 · Blocked by a rule: 1 · Already released: 1");
  });

  describe("translations", () => {
    afterEach(() => i18n.changeLanguage("en"));

    it("follows the active locale instead of hardcoded Portuguese", async () => {
      await i18n.changeLanguage("pt-BR");
      expect(describeRetryReleaseResult({ total: 2, promoted: 2, waiting: 0, gateSuppressed: 0, alreadyPromoted: 0, runs: [] }))
        .toBe("De volta à fila: 2");
      expect(i18n.t("agents.scheduledRetryRelease.button", { count: 3 })).toBe("Liberar retry agora (3)");
    });
  });
});
