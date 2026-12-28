import { describe, expect, it } from "vitest";
import { resolveRoute } from "../src/routing.js";

// Single Design/UX agent (ControleOnline/agents-mcp#355). The old Design and
// UX agents are terminated; legacy labels still route to Design/UX.
const agents = [
  { id: "dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" },
  { id: "d-old", name: "Design", urlKey: "design", role: "designer", status: "terminated" },
  { id: "u-old", name: "UX", urlKey: "ux", role: "designer", status: "terminated" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
];
const config = { routingRules: [], agentLabelPrefix: "agent:", deliveryAgent: "Developer", defaultAgentId: null, triageAgentId: null } as never;
const task = (labels: string[]) => ({ labels, assignees: [], envelope: { issueState: "open", projectColumn: "Ready" } }) as never;
const route = (labels: string[]) => resolveRoute(task(labels), config, agents).agentId;

describe("design-first routing (single Design/UX)", () => {
  it("new task without labels goes to Design/UX", () => expect(route([])).toBe("dux"));
  it("agent:developer without prototype goes to Design/UX", () => expect(route(["agent:developer"])).toBe("dux"));
  it("prototype-accepted releases the Developer", () => expect(route(["agent:developer", "agent:design-ux:prototype-accepted"])).toBe("dev"));
  it("prototype-rejected returns to Design/UX", () => expect(route(["agent:developer", "agent:design-ux:prototype-rejected"])).toBe("dux"));
  it("rejected wins over a stale accepted", () => expect(route(["agent:developer", "agent:design-ux:prototype-accepted", "agent:design-ux:prototype-rejected"])).toBe("dux"));
  it("agent:design-ux label routes to Design/UX", () => expect(route(["agent:design-ux"])).toBe("dux"));
  it("post-publication rejection goes to the Developer", () => expect(route(["agent:design-ux:rejected", "agent:developer"])).toBe("dev"));
  it("post-publication accepted does not re-open design-first", () => expect(route(["agent:design-ux:accepted", "agent:qa"])).toBe("qa"));
  it("explicit QA stage keeps QA", () => expect(route(["agent:qa"])).toBe("qa"));
});

describe("legacy design/ux labels map to Design/UX", () => {
  it("both old prototype-accepted release the Developer", () => expect(route(["agent:developer", "agent:design:prototype-accepted", "agent:ux:prototype-accepted"])).toBe("dev"));
  it("only one old prototype-accepted stays at Design/UX", () => expect(route(["agent:developer", "agent:design:prototype-accepted"])).toBe("dux"));
  it("old design prototype-rejected goes to Design/UX", () => expect(route(["agent:design:prototype-rejected"])).toBe("dux"));
  it("old ux prototype-rejected goes to Design/UX", () => expect(route(["agent:ux:prototype-rejected"])).toBe("dux"));
  it("old agent:design stage goes to Design/UX", () => expect(route(["agent:design"])).toBe("dux"));
  it("old agent:ux stage goes to Design/UX", () => expect(route(["agent:ux"])).toBe("dux"));
  it("comment command naming the old agent goes to Design/UX", () => expect(resolveRoute(task([]), config, agents, "ux").agentId).toBe("dux"));
});

describe("marketing hierarchy labels (agents-mcp#356)", () => {
  const mkt = [
    ...agents,
    { id: "cmo", name: "CMO", urlKey: "cmo", role: "cmo", status: "idle" },
    { id: "gm", name: "Gerente de Marketing", urlKey: "gerente-de-marketing", role: "pm", status: "idle" },
    { id: "am", name: "Analista de Marketing", urlKey: "analista-de-marketing", role: "general", status: "idle" },
    { id: "as", name: "Assistente de Marketing", urlKey: "assistente-de-marketing", role: "general", status: "idle" },
  ];
  const r = (labels: string[]) => resolveRoute(task(labels), config, mkt).agentId;
  it("agent:cmo routes to the CMO", () => expect(r(["agent:cmo"])).toBe("cmo"));
  it("agent:marketing-manager routes to the manager", () => expect(r(["agent:marketing-manager"])).toBe("gm"));
  it("agent:marketing-analyst routes to the analyst", () => expect(r(["agent:marketing-analyst"])).toBe("am"));
  it("legacy agent:marketing routes to the analyst", () => expect(r(["agent:marketing"])).toBe("am"));
  it("marketing work skips design-first", () => expect(r(["agent:marketing-manager"])).not.toBe("dux"));
  it("agent:marketing-assistant routes to the assistant (paperclip#283)", () => expect(r(["agent:marketing-assistant"])).toBe("as"));
  it("legacy agent:tutorial-assistant routes to the assistant", () => expect(r(["agent:tutorial-assistant"])).toBe("as"));
});
