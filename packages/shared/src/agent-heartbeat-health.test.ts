import { describe, expect, it } from "vitest";
import { computeAgentHeartbeatHealth, readAgentHeartbeatAlertConfig } from "./agent-heartbeat-health.js";

const now = new Date("2026-12-15T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3600_000);
const created = hoursAgo(24 * 30);

describe("computeAgentHeartbeatHealth", () => {
  it("is healthy below the default 6h threshold", () => {
    const result = computeAgentHeartbeatHealth({ status: "idle", lastHeartbeatAt: hoursAgo(5), createdAt: created }, now);
    expect(result).toMatchObject({ health: "healthy", thresholdHours: 6, neverBeat: false });
    expect(result.silenceSeconds).toBe(5 * 3600);
  });

  it("is late at the threshold and no_pulse at 24h", () => {
    expect(computeAgentHeartbeatHealth({ status: "idle", lastHeartbeatAt: hoursAgo(6), createdAt: created }, now).health).toBe("late");
    expect(computeAgentHeartbeatHealth({ status: "idle", lastHeartbeatAt: hoursAgo(33), createdAt: created }, now).health).toBe("no_pulse");
  });

  it("honours the per-agent threshold and mute flag", () => {
    const runtimeConfig = { heartbeatAlert: { thresholdHours: 12 } };
    expect(computeAgentHeartbeatHealth({ status: "idle", lastHeartbeatAt: hoursAgo(10), createdAt: created, runtimeConfig }, now).health).toBe("healthy");
    expect(computeAgentHeartbeatHealth({
      status: "idle", lastHeartbeatAt: hoursAgo(48), createdAt: created, runtimeConfig: { heartbeatAlert: { muted: true } },
    }, now).health).toBeNull();
  });

  it("excludes paused and terminated agents", () => {
    for (const status of ["paused", "terminated", "pending_approval"]) {
      expect(computeAgentHeartbeatHealth({ status, lastHeartbeatAt: hoursAgo(48), createdAt: created }, now).health).toBeNull();
    }
  });

  it("measures an agent that never beat from its creation", () => {
    expect(computeAgentHeartbeatHealth({ status: "idle", lastHeartbeatAt: null, createdAt: hoursAgo(1) }, now))
      .toMatchObject({ health: "healthy", neverBeat: true });
    expect(computeAgentHeartbeatHealth({ status: "idle", lastHeartbeatAt: null, createdAt: hoursAgo(25) }, now).health).toBe("no_pulse");
  });
});

describe("readAgentHeartbeatAlertConfig", () => {
  it("clamps out-of-range thresholds and ignores invalid values", () => {
    expect(readAgentHeartbeatAlertConfig({ heartbeatAlert: { thresholdHours: 0 } }).thresholdHours).toBe(1);
    expect(readAgentHeartbeatAlertConfig({ heartbeatAlert: { thresholdHours: 999 } }).thresholdHours).toBe(168);
    expect(readAgentHeartbeatAlertConfig({ heartbeatAlert: { thresholdHours: "x" } })).toEqual({ thresholdHours: 6, muted: false });
    expect(readAgentHeartbeatAlertConfig(null)).toEqual({ thresholdHours: 6, muted: false });
  });
});
