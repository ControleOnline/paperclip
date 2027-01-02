import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { noRouteMessage, resolveRoute, unusableRoutingTargets } from "../src/routing.js";
import type { ExternalCard } from "../src/types.js";
import { AGENTS, COMPANY, createEnv } from "./env.js";
import { LISTS } from "./fake-trello.js";

// #287: when no routed agent can take the card, the error and the health panel
// name the dead target instead of asking to configure routing.deliveryAgent.
const TERMINATED = AGENTS.map((a) => ({ ...a, status: "terminated" }));
const routing = { deliveryAgent: "Developer", defaultAgentId: "agent-dev" };

type Health = {
  routingTargetWarnings: string[];
  health: { status: string; warnings: string[]; lastError: { category: string; message: string } | null };
};

describe("dead routing targets (#287)", () => {
  it("names the terminated delivery and default agents in the config_invalid error", async () => {
    const env = await createEnv({ routing }, TERMINATED);
    env.fake.addCard({ id: "c27", idShort: 27, name: "Task", list: LISTS.ready });
    await expect(env.sync()).rejects.toThrow(/1 error/);
    const data = await env.harness.getData<Health>("health", { companyId: COMPANY });
    expect(data.health.lastError?.category).toBe("config_invalid");
    expect(data.health.lastError?.message).toContain(
      "no routing target for #27: delivery agent targets agent Developer in status terminated; default_route targets agent Developer in status terminated",
    );
    expect(data.health.lastError?.message).not.toContain("configure routing.deliveryAgent");
    expect(await env.issues()).toHaveLength(0);
  });

  it("lists the unusable configured targets in health, live and after a poll", async () => {
    const agents = AGENTS.map((a) => (a.id === "agent-dev" ? { ...a, status: "terminated" } : a.id === "agent-ops" ? { ...a, status: "paused" } : a));
    const env = await createEnv({
      routing: { ...routing, triageAgentId: "agent-gone", rules: [{ kind: "label", match: "deploy", agentId: "agent-ops" }] },
    }, agents);
    const live = await env.harness.getData<Health>("health", { companyId: COMPANY });
    expect(live.routingTargetWarnings).toEqual([
      "label rule deploy targets agent DevOps in status paused",
      "delivery agent targets agent Developer in status terminated",
      "default agent targets agent Developer in status terminated",
      "triage agent targets missing agent agent-gone",
    ]);
    await env.sync();
    const after = await env.harness.getData<Health>("health", { companyId: COMPANY });
    expect(after.health.warnings).toContain("routing: delivery agent targets agent Developer in status terminated");
  });

  it("reports nothing when every configured target is usable", async () => {
    const env = await createEnv({ routing });
    const live = await env.harness.getData<Health>("health", { companyId: COMPANY });
    expect(live.routingTargetWarnings).toEqual([]);
  });

  it("names the implicit delivery agent when only a missing triage agent is configured", () => {
    const card = { cardKey: "#5", labels: [], listId: "l", listName: "Ready", members: [] } as unknown as ExternalCard;
    const { config } = parseConfig({ routing: { triageAgentId: "agent-gone" } });
    const route = resolveRoute(card, config, TERMINATED);
    expect(route.agentId).toBeNull();
    expect(noRouteMessage(card.cardKey, config, route)).toBe(
      "no routing target for #5: delivery agent targets agent Developer in status terminated; triage agent is not configured or missing",
    );
    expect(unusableRoutingTargets(config, TERMINATED)).toEqual([
      "delivery agent targets agent Developer in status terminated",
      "triage agent targets missing agent agent-gone",
    ]);
  });
});
