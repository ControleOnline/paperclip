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
const GATES = ["agent:design-ux:prototype-accepted", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"];

describe("delivery gates hand off to DevOps (#272)", () => {
  it("routes to DevOps with all gates and no stage label (api-platform-common#49)", () => {
    const d = route(GATES);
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
