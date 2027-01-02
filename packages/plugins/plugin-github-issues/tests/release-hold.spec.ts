import { describe, expect, it } from "vitest";
import { resolveRoute } from "../src/routing.js";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// agents-brain-community#538 / paperclip#288: an issue in a frozen RC (rc/*
// label, every gate accepted, agent:devops removed) is homologation. It must
// not fall back to the repository rule (api-* -> Developer) nor re-call the
// delivery gates, which looped the owner on empty runs.
const agents = [
  { id: "sys", name: "SysAdmin", urlKey: "sysadmin", role: "general", status: "idle" },
  { id: "devops", name: "DevOps", urlKey: "devops", role: "devops", status: "idle" },
  { id: "sec", name: "Security", urlKey: "security", role: "security", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" },
];
const config = (rules: unknown[] = []) => ({
  routingRules: [{ kind: "repository", match: "ControleOnline/api-*", agentId: "dev", enabled: true }, ...rules],
  agentLabelPrefix: "agent:",
  deliveryAgent: "Developer",
  defaultAgentId: "dev",
  triageAgentId: "dev",
  admission: { exclusiveAgent: "SysAdmin" },
}) as never;
const GATES = ["agent:design-ux:design-nao-aplicavel", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"];
const RC = "rc/1.10.300-rc.1";
const route = (labels: string[], column = "In Review", opts: { state?: string; rules?: unknown[]; command?: string } = {}) =>
  resolveRoute({
    labels,
    assignees: [],
    envelope: { issueState: opts.state ?? "open", projectColumn: column, repository: "ControleOnline/api-platform-mcp" },
  } as never, config(opts.rules), agents, opts.command ?? null);

describe("release hold (agents-brain-community#538)", () => {
  it("holds an RC issue without a stage label instead of routing to Developer", () => {
    for (const column of ["In Review", "Working", "Deploy", ""]) {
      const d = route([...GATES, RC], column);
      expect(d.ruleKind, column).toBe("release_hold");
      expect(d.agentId, column).toBe("devops");
    }
  });
  it("without the rc label the previous routing is unchanged", () => {
    expect(route(GATES, "Working").ruleKind).toBe("delivery_gates");
    expect(route(GATES, "In Review").ruleKind).toBe("repository");
  });
  it("a stage label ends the hold", () => {
    expect(route([...GATES, RC, "agent:developer"]).agentId).toBe("dev");
    expect(route([...GATES, RC, "agent:devops"]).agentId).toBe("devops");
    expect(route([...GATES, RC, "agent:devops"]).ruleKind).not.toBe("release_hold");
    expect(route([...GATES, RC, "agent:sysadmin"]).agentId).toBe("sys");
  });
  it("a missing or rejected gate ends the hold", () => {
    expect(route([...GATES.filter((l) => l !== "agent:qa:accepted"), RC]).ruleKind).not.toBe("release_hold");
    expect(route([...GATES, RC, "agent:design-ux:prototype-rejected"]).ruleKind).not.toBe("release_hold");
  });
  it("decision labels such as agent:devops:production do not end the hold", () => {
    expect(route([...GATES, RC, "agent:devops:production"]).ruleKind).toBe("release_hold");
  });
  it("a closed issue is not held", () => {
    expect(route([...GATES, RC], "Done", { state: "closed" }).ruleKind).not.toBe("release_hold");
  });
  it("a project-column rule for the current column still claims the issue", () => {
    const rules = [{ kind: "project_column", match: "Deploy HLG", agentId: "devops", enabled: true }];
    expect(route([...GATES, RC], "Deploy HLG", { rules }).ruleKind).toBe("project_column");
    expect(route([...GATES, RC], "In Review", { rules }).ruleKind).toBe("release_hold");
  });
  it("a comment command still wins", () => {
    expect(route([...GATES, RC], "In Review", { command: "qa" }).agentId).toBe("qa");
  });
  it("holds with no owner when DevOps is unavailable", () => {
    const paused = agents.map((a) => (a.id === "devops" ? { ...a, status: "paused" } : a));
    const d = resolveRoute({ labels: [...GATES, RC], assignees: [], envelope: { issueState: "open", projectColumn: "In Review", repository: "ControleOnline/api-x" } } as never, config(), paused);
    expect(d.ruleKind).toBe("release_hold");
    expect(d.agentId).toBeNull();
  });
});

describe("release hold parks the task without waking anyone", () => {
  const BOARD = {
    runMode: "symphony_compatible",
    openStatuses: ["Ready"],
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [{ kind: "repository", match: REPO, agentId: "agent-dev" }] },
  };
  const wakesOf = (env: Awaited<ReturnType<typeof createEnv>>, issueId: string) => env.wake.mock.calls.filter((call) => call[0] === issueId);

  it("parks an in-progress task once, then a stage label re-activates it", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Security reviewed", labels: ["paperclip", ...GATES, "agent:qa"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-qa");
    await env.updateIssue(issue.id, { status: "in_progress" });
    env.wake.mockClear();

    // DevOps froze the RC: agent:qa (stale stage) gone, rc/* added.
    env.fake.touch(1, { labels: ["paperclip", ...GATES, RC] });
    await env.sync();
    let after = (await env.issues())[0]!;
    expect(after.status).toBe("backlog");
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(wakesOf(env, issue.id)).toHaveLength(0);
    let notes = (await env.comments(issue.id)).map((c) => c.body);
    expect(notes.filter((b) => b.includes("frozen RC"))).toHaveLength(1);
    expect(notes.some((b) => b.includes("should hand off"))).toBe(false);

    // Idempotent: later polls neither comment nor wake.
    await env.sync();
    notes = (await env.comments(issue.id)).map((c) => c.body);
    expect(notes.filter((b) => b.includes("frozen RC"))).toHaveLength(1);
    expect(wakesOf(env, issue.id)).toHaveLength(0);

    // Homologation rejected: a stage label routes and wakes again.
    env.fake.touch(1, { labels: ["paperclip", "agent:design-ux:design-nao-aplicavel", "agent:developer", RC] });
    await env.sync();
    after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });
});
