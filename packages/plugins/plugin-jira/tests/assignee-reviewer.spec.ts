import { describe, expect, it } from "vitest";
import { DEFAULT_DELIVERY_AGENT, parseConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { resolveReviewer } from "../src/routing.js";
import { doc, para } from "./fake-jira.js";
import { createEnv } from "./env.js";

function seedTask(env: Awaited<ReturnType<typeof createEnv>>) {
  env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Emitir CT-e", description: doc(para("Gerar o XML.")) });
}

function reviewers(issue: { executionPolicy?: { stages: Array<{ type: string; participants: Array<{ agentId?: string | null }> }> } | null }) {
  return (issue.executionPolicy?.stages ?? []).filter((s) => s.type === "review").flatMap((s) => s.participants.map((p) => p.agentId));
}

describe("delivery and reviewer agents", () => {
  it("exposes both agents in the panel's routing settings", () => {
    const routing = (manifest.instanceConfigSchema as { properties: { routing: { properties: Record<string, { type: string }> } } }).properties.routing;
    expect(routing.properties.deliveryAgent?.type).toBe("string");
    expect(routing.properties.reviewerAgent?.type).toBe("string");
  });

  it("defaults the delivery agent to Developer, keeps a legacy defaultAgentId, and lets the panel value win", () => {
    expect(parseConfig({ routing: {} }).config.deliveryAgent).toBe(DEFAULT_DELIVERY_AGENT);
    expect(parseConfig({ routing: { defaultAgentId: "agent-qa" } }).config.deliveryAgent).toBeNull();
    expect(parseConfig({ routing: { defaultAgentId: "agent-qa", deliveryAgent: "Developer", reviewerAgent: "Manager" } }).config)
      .toMatchObject({ deliveryAgent: "Developer", reviewerAgent: "Manager" });
  });

  it("delivers an unrouted import to Developer instead of the triage Manager", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage" } });
    seedTask(env);
    await env.sync();
    const [issue] = await env.issues();
    expect(issue!.assigneeAgentId).toBe("agent-dev");
    expect(reviewers(issue!)).toEqual([]);
  });

  it("hands the import to the configured delivery agent and makes the reviewer its review stage", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", deliveryAgent: "qa", reviewerAgent: "Manager" } });
    seedTask(env);
    await env.sync();
    const [issue] = await env.issues();
    expect(issue!.assigneeAgentId).toBe("agent-qa");
    expect(reviewers(issue!)).toEqual(["agent-triage"]);
  });

  it("skips a reviewer that is the assignee, missing, or unavailable", () => {
    const agents = [
      { id: "agent-dev", name: "Developer", urlKey: "developer", status: "idle" },
      { id: "agent-paused", name: "Sleeper", urlKey: "sleeper", status: "paused" },
    ];
    const config = (reviewerAgent: string) => parseConfig({ routing: { reviewerAgent } }).config;
    expect(resolveReviewer(config("Developer"), agents, "agent-dev")).toEqual({ agentId: null, warnings: [] });
    expect(resolveReviewer(config("Ghost"), agents, "agent-dev").warnings.join(" ")).toContain("Ghost");
    expect(resolveReviewer(config("Sleeper"), agents, "agent-dev").warnings.join(" ")).toContain("paused");
  });
});
