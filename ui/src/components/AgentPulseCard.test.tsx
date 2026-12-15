import { describe, expect, it } from "vitest";
import type { DashboardHeartbeatAlerts } from "@paperclipai/shared";
import { formatSilence, heartbeatAttentionDetail, heartbeatAttentionTitle } from "./AgentPulseCard";

const alerts = (late: number, noPulse: number): DashboardHeartbeatAlerts => ({
  defaultThresholdHours: 6, noPulseHours: 24, late, noPulse, healthy: 2, agents: [],
});

describe("AgentPulseCard helpers", () => {
  it("formats silence like the dashboard examples", () => {
    expect(formatSilence(33 * 3600)).toBe("1d 9h");
    expect(formatSilence(10 * 3600 + 30 * 60)).toBe("10h 30m");
    expect(formatSilence(45 * 60)).toBe("45m");
  });

  it("hides the attention line when every agent has a pulse", () => {
    expect(heartbeatAttentionTitle(alerts(0, 0))).toBeNull();
    expect(heartbeatAttentionTitle(undefined)).toBeNull();
  });

  it("summarises late and no-pulse agents, omitting zero counts", () => {
    expect(heartbeatAttentionTitle(alerts(3, 2))).toBe("5 agents without heartbeat for more than 6h");
    expect(heartbeatAttentionTitle(alerts(1, 0))).toBe("1 agent without heartbeat for more than 6h");
    expect(heartbeatAttentionDetail(alerts(3, 2))).toBe("2 no pulse (> 24h) · 3 late");
    expect(heartbeatAttentionDetail(alerts(3, 0))).toBe("3 late");
  });
});
