import { describe, expect, it } from "vitest";
import { activeProviderLimit, formatLimitCountdown, isWeeklyProviderLimit } from "./provider-limit";

const now = Date.parse("2026-12-06T12:00:00Z");
const later = (ms: number) => new Date(now + ms).toISOString();

describe("formatLimitCountdown", () => {
  it.each([
    [45_000, "45s"],
    [12 * 60_000, "12m"],
    [(3 * 60 + 12) * 60_000, "3h12m"],
    [3 * 3_600_000, "3h"],
    [(26 * 60 + 5) * 60_000, "1d 2h"],
    [48 * 3_600_000, "2d"],
  ])("formats %d ms as %s", (ms, expected) => {
    expect(formatLimitCountdown(later(ms), now)).toBe(expected);
  });

  it("returns null once the time passed or for a bad date", () => {
    expect(formatLimitCountdown(later(0), now)).toBeNull();
    expect(formatLimitCountdown(later(-1000), now)).toBeNull();
    expect(formatLimitCountdown("not a date", now)).toBeNull();
  });
});

describe("activeProviderLimit", () => {
  const limit = {
    kind: "provider_limit" as const, resetAt: later(60_000), reported: true, category: "rate_limit",
    since: null, activeModel: null, primaryModel: null, reason: null,
  };
  it("keeps a limit until its reset", () => {
    expect(activeProviderLimit({ providerLimit: limit }, now)).toBe(limit);
    expect(activeProviderLimit({ providerLimit: limit }, now + 60_000)).toBeNull();
    expect(activeProviderLimit({ providerLimit: null }, now)).toBeNull();
    expect(activeProviderLimit(null, now)).toBeNull();
  });
});

describe("isWeeklyProviderLimit (#88)", () => {
  const limit = {
    kind: "provider_limit" as const, resetAt: later(5 * 86_400_000), reported: true, category: "quota_exhausted",
    since: later(-60_000), activeModel: null, primaryModel: null, reason: null,
  };
  it("reads a reported reset days away as the weekly limit", () => {
    expect(isWeeklyProviderLimit(limit)).toBe(true);
    expect(isWeeklyProviderLimit({ ...limit, resetAt: later(5 * 3_600_000) })).toBe(false);
    expect(isWeeklyProviderLimit({ ...limit, reported: false })).toBe(false);
    expect(isWeeklyProviderLimit({ ...limit, since: null })).toBe(false);
    expect(isWeeklyProviderLimit({ ...limit, kind: "model_fallback" })).toBe(false);
    expect(isWeeklyProviderLimit(null)).toBe(false);
  });
});
