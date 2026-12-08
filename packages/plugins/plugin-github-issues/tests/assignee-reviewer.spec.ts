import { describe, expect, it } from "vitest";
import { DEFAULT_DELIVERY_AGENT, parseConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { resolveReviewer } from "../src/routing.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";

function seedIssue(env: Awaited<ReturnType<typeof createEnv>>) {
  env.fake.addIssue({ number: 1, title: "Emitir CT-e", body: "Gerar o XML.", labels: ["paperclip"] });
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
    const env = await createEnv();
    seedIssue(env);
    await env.sync();
    const [issue] = await env.issues();
    expect(issue!.assigneeAgentId).toBe("agent-dev");
    expect(reviewers(issue!)).toEqual([]);
  });

  it("hands the import to the configured delivery agent and makes the reviewer its review stage", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", deliveryAgent: "qa", reviewerAgent: "Manager" } });
    seedIssue(env);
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

describe("applying the panel's agents to imported issues", () => {
  it("moves open, not started imports to the delivery agent, sets the reviewer, and wakes one", async () => {
    const triageOnly = { triageAgentId: "agent-triage", deliveryAgent: "nobody", rules: [{ kind: "label", match: "qa", agentId: "agent-qa" }] };
    const env = await createEnv({ routing: triageOnly });
    for (const [id, key, labels] of [["10001", "TMS-1", []], ["10002", "TMS-2", []], ["10003", "TMS-3", ["qa"]], ["10004", "TMS-4", []]] as const) {
      env.fake.addIssue({ number: Number(id) - 10000, title: key, labels: ["paperclip", ...labels] });
    }
    await env.sync();
    const byTitle = async () => new Map((await env.issues()).map((i) => [i.title.split("] ")[1]!, i]));
    let issues = await byTitle();
    expect([...issues.values()].map((i) => i.assigneeAgentId).sort()).toEqual(["agent-qa", "agent-triage", "agent-triage", "agent-triage"]);
    await env.harness.ctx.issues.update(issues.get("TMS-2")!.id, { status: "in_progress" }, COMPANY);

    const config = baseConfig({ routing: { ...triageOnly, deliveryAgent: "agent-dev", reviewerAgent: "Manager" } });
    env.harness.setConfig(config);
    env.clock.advance(10 * 60_000);
    env.wake.mockClear();
    await env.plugin.definition.onConfigChanged!(config, { companyId: COMPANY });

    issues = await byTitle();
    expect(issues.get("TMS-1")!.assigneeAgentId).toBe("agent-dev");
    expect(issues.get("TMS-4")!.assigneeAgentId).toBe("agent-dev");
    expect(reviewers(issues.get("TMS-1")!)).toEqual(["agent-triage"]);
    expect(issues.get("TMS-2")!.assigneeAgentId).toBe("agent-triage");
    expect(reviewers(issues.get("TMS-2")!)).toEqual([]);
    expect(issues.get("TMS-3")!.assigneeAgentId).toBe("agent-qa");
    expect(reviewers(issues.get("TMS-3")!)).toEqual(["agent-triage"]);
    expect(env.wake).toHaveBeenCalledTimes(1);

    env.wake.mockClear();
    await env.plugin.definition.onConfigChanged!(config, { companyId: COMPANY });
    expect(env.wake).not.toHaveBeenCalled();
    expect((await env.comments(issues.get("TMS-1")!.id)).filter((c) => c.body.startsWith("Reassigned to Developer"))).toHaveLength(1);
  });

  it("wakes nobody while the delivery agent already has an issue in progress", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", deliveryAgent: "nobody" } });
    env.fake.addIssue({ number: 1, title: "TMS-1", labels: ["paperclip"] });
    await env.sync();
    await env.harness.ctx.issues.create({ companyId: COMPANY, title: "busy", status: "in_progress", assigneeAgentId: "agent-dev" });
    const config = baseConfig({ routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" } });
    env.harness.setConfig(config);
    env.clock.advance(10 * 60_000);
    env.wake.mockClear();
    await env.plugin.definition.onConfigChanged!(config, { companyId: COMPANY });
    const moved = (await env.issues()).find((i) => i.title.includes("TMS-1"))!;
    expect(moved.assigneeAgentId).toBe("agent-dev");
    expect(env.wake).not.toHaveBeenCalled();
  });
  it("moves imports handed over from a retired default agent, follows a new triage agent, and keeps hand-assigned ones", async () => {
    const retired = { triageAgentId: "agent-paused", deliveryAgent: "nobody" };
    const env = await createEnv({ routing: retired });
    env.fake.addIssue({ number: 1, title: "TMS-1", labels: ["paperclip"] });
    await env.sync();
    const imported = (await env.issues()).find((i) => i.title.includes("TMS-1"))!;
    expect(imported.assigneeAgentId).toBe("agent-paused");
    // The retired agent's work was handed over to another agent.
    await env.harness.ctx.issues.update(imported.id, { assigneeAgentId: "agent-qa" }, COMPANY);

    const config = baseConfig({ routing: { triageAgentId: "agent-dev", deliveryAgent: "nobody" } });
    env.harness.setConfig(config);
    env.clock.advance(10 * 60_000);
    await env.plugin.definition.onConfigChanged!(config, { companyId: COMPANY });
    const moved = (await env.issues()).find((i) => i.id === imported.id)!;
    expect(moved.assigneeAgentId).toBe("agent-dev");
    expect((await env.comments(imported.id)).some((c) => c.body.startsWith("Reassigned to Developer: it is the triage agent"))).toBe(true);

    // The default agent is available again, so a person's assignment stays.
    await env.harness.ctx.issues.update(imported.id, { assigneeAgentId: "agent-qa" }, COMPANY);
    const next = baseConfig({ routing: { triageAgentId: "agent-dev", deliveryAgent: "Developer" } });
    env.harness.setConfig(next);
    env.clock.advance(10 * 60_000);
    await env.plugin.definition.onConfigChanged!(next, { companyId: COMPANY });
    expect((await env.issues()).find((i) => i.id === imported.id)!.assigneeAgentId).toBe("agent-qa");
  });
});
