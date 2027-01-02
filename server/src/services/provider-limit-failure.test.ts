import { describe, expect, it } from "vitest";
import { classifyProviderLimitFailure, parseProviderRetryDelayMs } from "./provider-limit-failure.js";

const now = new Date("2026-12-06T12:00:00.000Z");

describe("classifyProviderLimitFailure", () => {
  it("reads a free-tier quota with a stated retry as a short wait", () => {
    const limit = classifyProviderLimitFailure({
      errorMessage: "You exceeded your current quota, please check your plan and billing details. Please retry in 54.2s.", now,
    });
    expect(limit).toMatchObject({ kind: "rate_limit", reported: true });
    expect(limit!.retryAt.getTime() - now.getTime()).toBe(54_200);
  });

  it("waits the model fallback interval for a daily quota without a reset time", () => {
    const limit = classifyProviderLimitFailure({
      errorMessage: "[API Error: You have exhausted your daily quota on this model]", now, fallbackWaitMs: 360 * 60_000,
    });
    expect(limit).toMatchObject({ kind: "quota", reported: false });
    expect(limit!.retryAt.getTime() - now.getTime()).toBe(360 * 60_000);
  });

  it("keeps a daily quota a quota and ignores Google's seconds-long retry hint (#15)", () => {
    const limit = classifyProviderLimitFailure({
      errorMessage: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 250, model: gemini-flash-latest (quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier). Please retry in 23.6s.", now, fallbackWaitMs: 360 * 60_000,
    });
    expect(limit).toMatchObject({ kind: "quota", reported: false });
    expect(limit!.retryAt.getTime() - now.getTime()).toBe(360 * 60_000);
  });

  it("reads exhausted credit as a quota even when redaction mangled the 402 (#306)", () => {
    const limit = classifyProviderLimitFailure({
      errorMessage: "ACP agent reported a terminal service failure.\nAPI Error: 4***REDACTED***2 This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
      errorCode: "acpx_turn_failed", now, fallbackWaitMs: 360 * 60_000,
    });
    expect(limit).toMatchObject({ kind: "quota", reported: false });
  });

  it("waits a minute for a bare 429", () => {
    const limit = classifyProviderLimitFailure({ errorMessage: "HTTP 429 Too Many Requests", now });
    expect(limit).toMatchObject({ kind: "rate_limit", reported: false });
    expect(limit!.retryAt.getTime() - now.getTime()).toBe(60_000);
  });

  it("keeps the adapter's own reset time", () => {
    const limit = classifyProviderLimitFailure({ errorFamily: "provider_quota", retryNotBefore: "2030-04-22T21:00:00.000Z", now });
    expect(limit!.retryAt.toISOString()).toBe("2030-04-22T21:00:00.000Z");
  });

  it("waits until a weekly limit's stated date, beyond a day (#88)", () => {
    const limit = classifyProviderLimitFailure({
      errorCode: "provider_quota",
      errorMessage: "You've hit your weekly limit · resets Dec 14, 12am (America/Sao_Paulo)",
      now,
    });
    expect(limit).toMatchObject({ kind: "quota", reported: true });
    expect(limit!.retryAt.toISOString()).toBe("2026-12-14T03:00:00.000Z");
  });

  it("ignores failures that are not allowance limits", () => {
    expect(classifyProviderLimitFailure({ errorMessage: "Command failed: tests did not pass", now })).toBeNull();
  });
});

describe("parseProviderRetryDelayMs", () => {
  it("reads the common provider forms", () => {
    expect(parseProviderRetryDelayMs("Please retry in 54s")).toBe(54_000);
    expect(parseProviderRetryDelayMs('"retryDelay": "30s"')).toBe(30_000);
    expect(parseProviderRetryDelayMs("Retry-After: 12")).toBe(12_000);
    expect(parseProviderRetryDelayMs("try again in 2 minutes")).toBe(120_000);
    expect(parseProviderRetryDelayMs("no hint here")).toBeNull();
  });
});
