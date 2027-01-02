import { describe, expect, it } from "vitest";
import { AUTH_FAILURE_ERROR_THRESHOLD, AuthFailureTracker } from "../src/auth-failure-streak.js";

// #437 (agents-brain-community#738): the sync failed with 401 for ~1h40 while
// the plugin health still said "ok".
describe("github issues auth failure streak (#437)", () => {
  it("reports ok with no failures", () => {
    expect(new AuthFailureTracker().health().status).toBe("ok");
  });

  it("is degraded below the threshold and error from the threshold on", () => {
    const t = new AuthFailureTracker();
    for (let i = 1; i < AUTH_FAILURE_ERROR_THRESHOLD; i++) {
      t.recordFailure("c1", "GitHub rejected credentials (401)", `2027-01-02T06:0${i}:00.000Z`);
      expect(t.health().status).toBe("degraded");
    }
    const streak = t.recordFailure("c1", "GitHub rejected credentials (401)", "2027-01-02T06:30:00.000Z");
    expect(streak.count).toBe(AUTH_FAILURE_ERROR_THRESHOLD);
    expect(streak.firstAt).toBe("2027-01-02T06:01:00.000Z");
    const health = t.health();
    expect(health.status).toBe("error");
    expect(health.message).toContain("c1");
    expect(health.message).toContain("2027-01-02T06:01:00.000Z");
  });

  it("a successful sync resets the streak", () => {
    const t = new AuthFailureTracker();
    for (let i = 0; i < AUTH_FAILURE_ERROR_THRESHOLD; i++) t.recordFailure("c1", "401", "2027-01-02T06:00:00.000Z");
    t.reset("c1");
    expect(t.health().status).toBe("ok");
    expect(t.recordFailure("c1", "401", "2027-01-02T07:00:00.000Z").count).toBe(1);
  });

  it("keeps companies apart", () => {
    const t = new AuthFailureTracker();
    for (let i = 0; i < AUTH_FAILURE_ERROR_THRESHOLD; i++) t.recordFailure("c1", "401", "2027-01-02T06:00:00.000Z");
    t.recordFailure("c2", "401", "2027-01-02T06:00:00.000Z");
    t.reset("c2");
    expect(t.health().status).toBe("error");
    t.reset("c1");
    expect(t.health().status).toBe("ok");
  });
});
