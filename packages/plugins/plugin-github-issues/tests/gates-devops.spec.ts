import { describe, expect, it } from "vitest";
import { resolveRoute } from "../src/routing.js";

// #272: all delivery gates accepted -> DevOps, synthesised by the plugin
// from the decision labels. DevOps builds the RC and moves to In Review;
// the plugin never skips DevOps, never touches human columns.
const agents = [
  { id: "sys", name: "SysAdmin", urlKey: "sysadmin", role: "general", status: "idle" },
  { id: "cto", name: "CTO", urlKey: "cto", role: "cto", status: "idle" },
  { id: "devops", name: "DevOps", urlKey: "devops", role: "devops", status: "idle" },
  { id: "sec", name: "Security", urlKey: "security", role: "security", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" },
];
const config = {
  routingRules: [{ kind: "repository", match: "ControleOnline/api-*", agentId: "dev", enabled: true }],
  agentLabelPrefix: "agent:",
  deliveryAgent: "Developer",
  defaultAgentId: "dev",
  triageAgentId: "dev",
  admission: { exclusiveAgent: "SysAdmin" },
} as never;
const route = (labels: string[], column = "Working") =>
  resolveRoute({ labels, assignees: [], envelope: { issueState: "open", projectColumn: column, repository: "ControleOnline/api-platform-common" } } as never, config, agents);
const GATES = ["agent:design-ux:prototype-accepted", "agent:design-ux:accepted", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"];
// QA + Security accepted, implemented screen not yet approved by Design/UX (#632/#647).
const NO_DESIGN = GATES.filter((l) => l !== "agent:design-ux:accepted");

describe("delivery gates hand off to DevOps (#272)", () => {
  it("routes to DevOps with all gates and no stage label (api-platform-common#49)", () => {
    const d = route(GATES);
    expect(d.agentId).toBe("devops");
    expect(d.ruleKind).toBe("delivery_gates");
  });
  it("QA accepted proves the Developer delivered: gates without developer:done still go to DevOps (paperclip#348, ui-common#342)", () => {
    const d = route(GATES.filter((l) => l !== "agent:developer:done"), "Ready");
    expect(d.agentId).toBe("devops");
    expect(d.ruleKind).toBe("delivery_gates");
  });
  it("design-nao-aplicavel satisfies the design gate", () => {
    expect(route(["agent:design-ux:design-nao-aplicavel", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"], "Ready").agentId).toBe("devops");
  });
  it("a stale lower stage label does not keep the task", () => {
    expect(route([...GATES, "agent:security"]).agentId).toBe("devops");
    expect(route([...GATES, "agent:qa"]).agentId).toBe("devops");
  });
  it("missing a gate does not call DevOps", () => {
    expect(route(GATES.filter((l) => l !== "agent:security:accepted")).agentId).not.toBe("devops");
    expect(route([...GATES, "agent:design-ux:prototype-rejected"]).agentId).not.toBe("devops");
  });
  it("agent:devops:done does not re-call DevOps", () => {
    expect(route([...GATES, "agent:devops:done"]).agentId).not.toBe("devops");
  });
  it("human columns are untouched", () => {
    for (const column of ["Backlog", "Blocked", "In Review", "Deploy", "Done"]) {
      expect(route(GATES, column).agentId, column).not.toBe("devops");
    }
  });
  it("SysAdmin and CTO stages win over DevOps", () => {
    expect(route([...GATES, "agent:sysadmin"]).agentId).toBe("sys");
    expect(route([...GATES, "agent:cto"]).agentId).toBe("cto");
  });
});

describe("screen task needs agent:design-ux:accepted before DevOps (agents-brain-community#647)", () => {
  it("prototype-accepted + QA + Security without design-ux:accepted routes to Design/UX, not DevOps", () => {
    const d = route(NO_DESIGN);
    expect(d.agentId).toBe("dux");
    expect(d.ruleKind).toBe("agent_label");
  });
  it("a Security-applied agent:devops does not send it to DevOps without design-ux:accepted", () => {
    expect(route([...NO_DESIGN, "agent:devops"]).agentId).toBe("dux");
  });
  it("DevOps's reroute label agent:design-ux reaches Design/UX", () => {
    expect(route([...NO_DESIGN, "agent:design-ux"]).agentId).toBe("dux");
  });
  it("Design/UX approval completes the gates and routes to DevOps with no stage label", () => {
    const d = route([...NO_DESIGN, "agent:design-ux:accepted"]);
    expect(d.agentId).toBe("devops");
    expect(d.ruleKind).toBe("delivery_gates");
  });
  it("a Design/UX rejection does not call DevOps; the Developer label wins", () => {
    expect(route([...GATES, "agent:design-ux:rejected"]).agentId).not.toBe("devops");
    expect(route([...NO_DESIGN, "agent:design-ux:rejected", "agent:developer"]).agentId).toBe("dev");
  });
  it("an earlier stage in progress keeps its owner", () => {
    expect(route([...NO_DESIGN, "agent:qa"]).agentId).toBe("qa");
    expect(route([...NO_DESIGN, "agent:security"]).agentId).toBe("sec");
  });
  it("human columns and higher stages are untouched", () => {
    for (const column of ["Backlog", "Blocked", "In Review", "Deploy", "Done"]) {
      expect(route(NO_DESIGN, column).agentId, column).not.toBe("dux");
    }
    expect(route([...NO_DESIGN, "agent:cto"]).agentId).toBe("cto");
  });
});
