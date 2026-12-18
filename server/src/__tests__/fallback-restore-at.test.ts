import { describe, expect, it } from "vitest";
import { fallbackRestoreAt } from "../services/model-fallback.js";

describe("fallbackRestoreAt (#247)", () => {
  const now = new Date("2026-12-18T15:32:46.965Z"); // 12:32 in America/Sao_Paulo

  it("uses the reset clock time the provider states", () => {
    const at = fallbackRestoreAt({ now, restoreAfterMinutes: 360,
      errorMessage: "ACP agent reported a terminal limit failure.\nYou've hit your 5-hour limit · resets 1pm (America/Sao_Paulo)" });
    expect(at.toISOString()).toBe("2026-12-18T16:00:00.000Z");
  });

  it("uses the run's reported reset time", () => {
    const resetAt = new Date("2026-12-18T17:00:00.000Z");
    expect(fallbackRestoreAt({ now, restoreAfterMinutes: 360, resetAt })).toEqual(resetAt);
  });

  it("never waits longer than restoreAfterMinutes", () => {
    const resetAt = new Date("2026-12-20T00:00:00.000Z");
    expect(fallbackRestoreAt({ now, restoreAfterMinutes: 60, resetAt }).toISOString()).toBe("2026-12-18T16:32:46.965Z");
  });

  it("falls back to restoreAfterMinutes when no reset is stated", () => {
    expect(fallbackRestoreAt({ now, restoreAfterMinutes: 360, errorMessage: "usage limit" }).toISOString())
      .toBe("2026-12-18T21:32:46.965Z");
  });
});
