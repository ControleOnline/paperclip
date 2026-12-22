import { describe, expect, it } from "vitest";
import { resolveRoute } from "../src/routing.js";

// agents-brain-community#570: an issue of a repository owned by the CTO
// (governance/internal software) that reaches the release columns without a
// stage label (DevOps removes agent:devops when it moves the card to In
// Review) belongs to DevOps, not to the repository owner. Before the fix the
// repository rule won and the CTO had to reapply agent:devops by hand; its
// hand-on then moved the card from Deploy back to Working (paperclip#233).
const agents = [
  { id: "sys", name: "SysAdmin", urlKey: "sysadmin", role: "general", status: "idle" },
  { id: "cto", name: "CTO", urlKey: "cto", role: "cto", status: "idle" },
  { id: "devops", name: "DevOps", urlKey: "devops", role: "devops", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
];
const rules = [
  { kind: "repository", match: "ControleOnline/paperclip", agentId: "cto", enabled: true },
  { kind: "project_column", match: "Deploy HLG", agentId: "devops", enabled: true },
  { kind: "project_column", match: "Deploy", agentId: "devops", enabled: true },
];
const config = (routingRules = rules) => ({
  routingRules,
  agentLabelPrefix: "agent:",
  deliveryAgent: "Developer",
  defaultAgentId: "dev",
  triageAgentId: "dev",
  admission: { exclusiveAgent: "SysAdmin" },
}) as never;
const route = (labels: string[], column: string, issueState = "open", routingRules = rules) =>
  resolveRoute({ labels, assignees: [], envelope: { issueState, projectColumn: column, repository: "ControleOnline/paperclip" } } as never, config(routingRules), agents);
const GATES = ["agent:design-ux:design-nao-aplicavel", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"];

describe("governance repository release columns route to DevOps (#570)", () => {
  it("Deploy without a stage label goes to DevOps, not the repository owner", () => {
    const d = route(GATES, "Deploy");
    expect(d.agentId).toBe("devops");
    expect(d.ruleKind).toBe("project_column");
  });
  it("Deploy HLG without a stage label goes to DevOps", () => {
    expect(route(GATES, "Deploy HLG").agentId).toBe("devops");
  });
  it("Deploy wins even after agent:devops:done (production still pending)", () => {
    expect(route([...GATES, "agent:devops:done"], "Deploy").agentId).toBe("devops");
  });
  it("In Review stays a human column: only the stage label routes it (#272)", () => {
    expect(route(GATES, "In Review").agentId).toBe("cto");
    expect(route([...GATES, "agent:devops"], "In Review").agentId).toBe("devops");
  });
  it("Ready/Working without a stage label still enter through the repository owner", () => {
    expect(route([], "Ready").agentId).toBe("cto");
    expect(route(["agent:developer:done"], "Working").agentId).toBe("cto");
  });
  it("a stage label still wins over the release column", () => {
    expect(route([...GATES, "agent:devops"], "Deploy").agentId).toBe("devops");
    expect(route(["agent:developer:done", "agent:qa"], "Deploy").agentId).toBe("qa");
  });
  it("the exclusive (incident) agent's label still wins", () => {
    expect(route([...GATES, "agent:sysadmin"], "Deploy").agentId).toBe("sys");
  });
  it("a closed issue in Deploy is not routed to DevOps by the column", () => {
    expect(route(GATES, "Deploy", "closed").agentId).toBe("cto");
  });
  it("without a project_column rule Deploy keeps the repository owner", () => {
    expect(route(GATES, "Deploy", "open", rules.filter((r) => r.kind === "repository")).agentId).toBe("cto");
  });
});
