import { describe, expect, it } from "vitest";
import {
  PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS,
  providerQuotaMonitorMaxAttempts,
} from "../services/recovery/provider-quota-monitor-budget.js";

// ControleOnline fork (#110): the quota monitor must not reschedule forever.
describe("providerQuotaMonitorMaxAttempts", () => {
  it("uses the default when unset or blank", () => {
    expect(providerQuotaMonitorMaxAttempts({})).toBe(PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS);
    expect(providerQuotaMonitorMaxAttempts({ PAPERCLIP_PROVIDER_QUOTA_MONITOR_MAX_ATTEMPTS: "  " }))
      .toBe(PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS);
  });

  it("reads a positive integer", () => {
    expect(providerQuotaMonitorMaxAttempts({ PAPERCLIP_PROVIDER_QUOTA_MONITOR_MAX_ATTEMPTS: "5" })).toBe(5);
  });

  it("treats 0 as no bound", () => {
    expect(providerQuotaMonitorMaxAttempts({ PAPERCLIP_PROVIDER_QUOTA_MONITOR_MAX_ATTEMPTS: "0" })).toBeNull();
  });

  it("falls back to the default for invalid values", () => {
    for (const raw of ["-1", "abc", "3.5", "10x"]) {
      expect(providerQuotaMonitorMaxAttempts({ PAPERCLIP_PROVIDER_QUOTA_MONITOR_MAX_ATTEMPTS: raw }))
        .toBe(PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS);
    }
  });
});
