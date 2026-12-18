import { describe, expect, it } from "vitest";
import { repositoryMatches, resolveRoute } from "../src/routing.js";

// Wildcard repository rules (ControleOnline, 2026-12-18): every api-
// repository (API and its modules) skips Design/UX and goes straight to the
// Developer; ui- and app- repositories keep the design-first flow.
const agents = [
  { id: "dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "cto", name: "CTO", urlKey: "cto", role: "cto", status: "idle" },
];
const config = {
  routingRules: [
    { kind: "repository", match: "ControleOnline/api-*", agentId: "dev", enabled: true },
    { kind: "repository", match: "ControleOnline/agents-mcp", agentId: "cto", enabled: true },
  ],
  agentLabelPrefix: "agent:",
  deliveryAgent: "Developer",
  defaultAgentId: null,
  triageAgentId: null,
  admission: { exclusiveAgent: null },
} as never;
const task = (repository: string, labels: string[] = []) => ({
  labels,
  assignees: [],
  envelope: { issueState: "open", stateReason: null, projectColumn: "Ready", repository },
}) as never;
const route = (repository: string, labels: string[] = []) => resolveRoute(task(repository, labels), config, agents as never);

describe("repositoryMatches wildcard", () => {
  it("matches every repository under the prefix", () => {
    expect(repositoryMatches("ControleOnline/api-*", "ControleOnline/api-community")).toBe(true);
    expect(repositoryMatches("ControleOnline/api-*", "controleonline/api-platform-common")).toBe(true);
    expect(repositoryMatches("ControleOnline/api-*", "ControleOnline/api-novo-modulo")).toBe(true);
  });
  it("does not match other prefixes, owners or partial names", () => {
    expect(repositoryMatches("ControleOnline/api-*", "ControleOnline/ui-common")).toBe(false);
    expect(repositoryMatches("ControleOnline/api-*", "ControleOnline/app-community")).toBe(false);
    expect(repositoryMatches("ControleOnline/api-*", "Outro/api-community")).toBe(false);
    expect(repositoryMatches("ControleOnline/api-*", "ControleOnline/xapi-community")).toBe(false);
  });
  it("keeps exact matching without a wildcard", () => {
    expect(repositoryMatches("ControleOnline/agents-mcp", "controleonline/agents-mcp")).toBe(true);
    expect(repositoryMatches("ControleOnline/agents-mcp", "ControleOnline/agents-mcp-x")).toBe(false);
  });
  it("escapes regex characters in the pattern", () => {
    expect(repositoryMatches("ControleOnline/api.x-*", "ControleOnline/apiAx-1")).toBe(false);
  });
});

describe("api-* repositories skip Design/UX", () => {
  it("a new api issue goes to the Developer, not Design/UX", () => {
    const d = route("ControleOnline/api-community");
    expect(d.agentId).toBe("dev");
    expect(d.ruleKind).toBe("repository");
  });
  it("an api module issue goes to the Developer", () => {
    expect(route("ControleOnline/api-platform-mcp").agentId).toBe("dev");
  });
  it("a stage label still moves the api issue on (QA after delivery)", () => {
    expect(route("ControleOnline/api-community", ["agent:qa"]).agentId).toBe("qa");
  });
  it("ui- repositories keep design-first", () => {
    expect(route("ControleOnline/ui-common").agentId).toBe("dux");
  });
  it("the exact agents-mcp rule still routes to the CTO", () => {
    expect(route("ControleOnline/agents-mcp").agentId).toBe("cto");
  });
});
