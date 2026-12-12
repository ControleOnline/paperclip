import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { repositoryMatches, resolveRoute, routingFingerprint } from "../src/routing.js";
import { baseConfig, createEnv } from "./env.js";

// Repository routing (2026-12-12): a repository belongs to one agent
// (ControleOnline/agents-mcp -> CTO). It beats design-first, explicit stage
// labels beat it, and the rest follows the normal flow: Design/UX first,
// Developer only after prototype-accepted or as the final fallback.
const agents = [
  { id: "dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "sec", name: "Security", urlKey: "security", role: "security", status: "idle" },
  { id: "cto", name: "CTO", urlKey: "cto", role: "cto", status: "idle" },
];
const repoRule = { kind: "repository", match: "ControleOnline/agents-mcp", agentId: "cto", enabled: true };
const config = (rules: unknown[] = [repoRule]) => ({
  routingRules: rules,
  agentLabelPrefix: "agent:",
  deliveryAgent: "Developer",
  defaultAgentId: null,
  triageAgentId: null,
}) as never;
const task = (labels: string[], repository = "ControleOnline/agents-mcp", extra: Record<string, unknown> = {}) => ({
  labels,
  assignees: [],
  envelope: { issueState: "open", stateReason: null, projectColumn: "Ready", repository, ...extra },
}) as never;
const route = (labels: string[], repository?: string, cfg = config()) => resolveRoute(task(labels, repository), cfg, agents);

describe("repository routing precedence", () => {
  it("agents-mcp without prototype goes to the CTO, not Design/UX", () => {
    const decision = route([]);
    expect(decision.agentId).toBe("cto");
    expect(decision.ruleKind).toBe("repository");
  });
  it("agents-mcp with agent:developer still goes to the CTO", () => {
    expect(route(["agent:developer"]).agentId).toBe("cto");
  });
  it("agents-mcp with prototype-accepted still goes to the CTO", () => {
    expect(route(["agent:developer", "agent:design-ux:prototype-accepted"]).agentId).toBe("cto");
  });
  it("explicit QA stage in agents-mcp keeps QA", () => {
    expect(route(["agent:qa"]).agentId).toBe("qa");
  });
  it("explicit Security stage in agents-mcp keeps Security", () => {
    expect(route(["agent:security"]).agentId).toBe("sec");
  });
  it("a verdict label is not a stage: agent:qa:approved in agents-mcp goes to the CTO", () => {
    expect(route(["agent:qa:approved"]).agentId).toBe("cto");
  });
  it("comment command beats the repository rule", () => {
    expect(resolveRoute(task([]), config(), agents, "developer").agentId).toBe("dev");
  });
  it("agent:cto in another repository routes to the CTO as a stage", () => {
    expect(route(["agent:cto"], "ControleOnline/api-community").agentId).toBe("cto");
  });
});

describe("the rest follows the normal flow", () => {
  it("repository without a rule and without prototype goes to Design/UX", () => {
    expect(route([], "ControleOnline/api-community").agentId).toBe("dux");
  });
  it("repository without a rule, agent:developer without prototype goes to Design/UX", () => {
    expect(route(["agent:developer"], "ControleOnline/api-community").agentId).toBe("dux");
  });
  it("repository without a rule, prototype-accepted releases the Developer", () => {
    expect(route(["agent:developer", "agent:design-ux:prototype-accepted"], "ControleOnline/api-community").agentId).toBe("dev");
  });
  it("no repository rule at all: agents-mcp follows design-first", () => {
    expect(route([], "ControleOnline/agents-mcp", config([])).agentId).toBe("dux");
  });
  it("disabled repository rule does not route", () => {
    expect(route([], "ControleOnline/agents-mcp", config([{ ...repoRule, enabled: false }])).agentId).toBe("dux");
  });
});

describe("repository match forms", () => {
  it("bare repository name matches under the owner", () => {
    expect(repositoryMatches("agents-mcp", "ControleOnline/agents-mcp")).toBe(true);
    expect(route([], "ControleOnline/agents-mcp", config([{ ...repoRule, match: "agents-mcp" }])).agentId).toBe("cto");
  });
  it("match is case-insensitive", () => {
    expect(repositoryMatches("controleonline/AGENTS-MCP", "ControleOnline/agents-mcp")).toBe(true);
    expect(repositoryMatches("AGENTS-MCP", "ControleOnline/agents-mcp")).toBe(true);
  });
  it("full match under another owner does not match", () => {
    expect(repositoryMatches("Other/agents-mcp", "ControleOnline/agents-mcp")).toBe(false);
  });
  it("another repository does not match", () => {
    expect(repositoryMatches("ControleOnline/agents-mcp", "ControleOnline/api-community")).toBe(false);
  });
});

describe("reopened state", () => {
  const reopenedRule = { kind: "state", match: "reopened", agentId: "dev", enabled: true };
  const cfg = config([repoRule, reopenedRule]);
  it("reopened agents-mcp goes to the CTO (repository beats the state rule)", () => {
    const decision = resolveRoute(task(["agent:design-ux:prototype-accepted"], "ControleOnline/agents-mcp", { stateReason: "reopened" }), cfg, agents);
    expect(decision.agentId).toBe("cto");
  });
  it("reopened other repository goes back to its fixer", () => {
    const decision = resolveRoute(task(["agent:design-ux:prototype-accepted"], "ControleOnline/api-community", { stateReason: "reopened" }), cfg, agents);
    expect(decision.agentId).toBe("dev");
    expect(decision.ruleKind).toBe("state");
  });
});

describe("fingerprint and config parsing", () => {
  it("configuring a repository rule changes the fingerprint, re-routing existing links", () => {
    const withRule = resolveRoute(task([]), config(), agents).fingerprint;
    const withoutRule = resolveRoute(task([]), config([]), agents).fingerprint;
    expect(withRule).not.toBe(withoutRule);
  });
  it("fingerprint includes the repository only while a repository rule exists", () => {
    const a = task([], "ControleOnline/agents-mcp") as never;
    const b = task([], "ControleOnline/api-community") as never;
    expect(routingFingerprint(a, false, true)).not.toBe(routingFingerprint(b, false, true));
    expect(routingFingerprint(a)).toBe(routingFingerprint(b));
  });
  it("parseConfig keeps a repository rule and drops an invalid match", () => {
    const parsed = parseConfig({
      routing: {
        rules: [
          { kind: "repository", match: "ControleOnline/agents-mcp", agentId: "cto" },
          { kind: "repository", match: "agents-mcp", agentId: "cto" },
          { kind: "repository", match: "a/b/c", agentId: "cto" },
        ],
      },
    });
    expect(parsed.config.routingRules).toHaveLength(2);
    expect(parsed.warnings.join(" ")).toContain("a/b/c");
  });
});

describe("repository routing in sync", () => {
  const routingWithout = { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] };
  const routingWith = {
    triageAgentId: "agent-triage",
    deliveryAgent: "Developer",
    rules: [{ kind: "repository", match: "acme/app", agentId: "agent-qa" }],
  };

  it("imports a Ready-column issue of the repository to the rule agent and wakes it", async () => {
    const env = await createEnv({ routing: routingWith });
    env.fake.addIssue({ number: 1, title: "Governance", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-qa");
    expect(issue.status).toBe("todo");
    expect(env.wake.mock.calls.filter((call) => call[0] === issue.id)).toHaveLength(1);
  });

  it("re-routes existing todo tasks when the rule is configured, waking the agent once", async () => {
    const env = await createEnv({ routing: routingWithout });
    env.fake.addIssue({ number: 1, title: "One", labels: ["paperclip"] });
    env.fake.addIssue({ number: 2, title: "Two", labels: ["paperclip"] });
    await env.sync();
    expect((await env.issues()).every((i) => i.assigneeAgentId === "agent-dev")).toBe(true);
    env.wake.mockClear();
    env.harness.setConfig(baseConfig({ routing: routingWith }));
    await env.sync();
    const after = await env.issues();
    expect(after.every((i) => i.assigneeAgentId === "agent-qa" && i.status === "todo")).toBe(true);
    expect(env.wake.mock.calls).toHaveLength(1);
  });

  it("never touches a blocked task, and re-routes it once it is todo again", async () => {
    const env = await createEnv({ routing: routingWithout });
    env.fake.addIssue({ number: 1, title: "Blocked work", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "blocked" });
    env.wake.mockClear();
    env.harness.setConfig(baseConfig({ routing: routingWith }));
    await env.sync();
    let after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("blocked");
    expect(env.wake).not.toHaveBeenCalled();
    await env.updateIssue(issue.id, { status: "todo" });
    await env.sync();
    after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
  });
});

describe("paused Design/UX keeps its queue", () => {
  const pausedAgents = agents.map((a) => a.id === "dux" ? { ...a, status: "paused" } : a);
  it("other repository without prototype queues at the paused Design/UX, not the Developer", () => {
    expect(resolveRoute(task([], "ControleOnline/api-community"), config(), pausedAgents).agentId).toBe("dux");
  });
  it("agent:developer without prototype queues at the paused Design/UX", () => {
    expect(resolveRoute(task(["agent:developer"], "ControleOnline/api-community"), config(), pausedAgents).agentId).toBe("dux");
  });
  it("agents-mcp still goes to the CTO while Design/UX is paused", () => {
    expect(resolveRoute(task([]), config(), pausedAgents).agentId).toBe("cto");
  });
  it("explicit agent:design-ux queues at the paused Design/UX", () => {
    expect(resolveRoute(task(["agent:design-ux"], "ControleOnline/api-community"), config(), pausedAgents).agentId).toBe("dux");
  });
});
