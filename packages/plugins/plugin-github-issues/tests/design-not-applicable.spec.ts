import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { DEFAULT_DESIGN_POLICY, DESIGN_NOT_APPLICABLE_LABEL, LEGACY_DESIGN_NOT_APPLICABLE_LABEL, classifyDesign, deliveryGates, parseDesignPolicy } from "../src/design.js";
import { resolveRoute } from "../src/routing.js";
import { AGENTS, baseConfig, createEnv } from "./env.js";

// Design/UX gate for tasks without UI (ControleOnline/paperclip#268,
// agents-brain-community#520): the plugin labels agent:design-ux:not-applicable
// on admission. The label satisfies the gate, so the task never waits for a prototype.

const policy = DEFAULT_DESIGN_POLICY;
const cls = (repository: string, title = "Change", labels: string[] = []) => classifyDesign({ labels, title, envelope: { repository } }, policy);

describe("classifyDesign (deterministic, fail-safe)", () => {
  it("API, MCP and SDK repositories have no UI", () => {
    expect(cls("ControleOnline/api-platform-orders").value).toBe("not_applicable");
    expect(cls("ControleOnline/api-platform-mcp").value).toBe("not_applicable");
    expect(cls("ControleOnline/ml-mcp").value).toBe("not_applicable");
    expect(cls("ControleOnline/healthcheck-sdk").value).toBe("not_applicable");
    expect(cls("ControleOnline/whatsapp-sdk-php").value).toBe("not_applicable");
    expect(cls("ControleOnline/agents-brain-community").value).toBe("not_applicable");
  });
  it("backend/governance labels and title markers have no UI", () => {
    expect(cls("ControleOnline/paperclip", "Plugin sync", ["governanca"]).value).toBe("not_applicable");
    expect(cls("ControleOnline/paperclip", "[governanca][critico] Plugin nao captura Working").value).toBe("not_applicable");
    expect(cls("ControleOnline/monitor-service", "Retry", ["backend"]).value).toBe("not_applicable");
  });
  it("ui-* and app-* repositories need the prototype", () => {
    expect(cls("ControleOnline/ui-crm").value).toBe("required");
    expect(cls("ControleOnline/app-community", "deps: bump").value).toBe("required");
  });
  it("a UI signal beats a no-UI signal", () => {
    expect(cls("ControleOnline/api-platform-users", "Tela de recuperação de senha").value).toBe("required");
    expect(cls("ControleOnline/paperclip", "[governanca] new dashboard").value).toBe("required");
    expect(cls("ControleOnline/agents-brain-community", "x", ["frontend"]).value).toBe("required");
  });
  it("ambiguous means UI (fail-safe)", () => {
    const d = cls("ControleOnline/healthcheck-wordpress", "Plugin update");
    expect(d.value).toBe("required");
    expect(d.reason).toContain("fail-safe");
  });
  it("an existing design label leaves the decision to Design/UX", () => {
    expect(cls("ControleOnline/api-community", "x", ["agent:design-ux"]).value).toBe("required");
    expect(cls("ControleOnline/api-community", "x", ["agent:design-ux:prototype-accepted"]).value).toBe("required");
  });
  it("the label itself is honoured", () => {
    expect(cls("ControleOnline/ui-crm", "x", [DESIGN_NOT_APPLICABLE_LABEL]).value).toBe("not_applicable");
  });
  it("panel config overrides the defaults; absent = defaults", () => {
    expect(parseConfig({}).config.design).toEqual(DEFAULT_DESIGN_POLICY);
    const custom = parseDesignPolicy({ enabled: false, notApplicableRepositories: ["*/svc-*"] });
    expect(custom.enabled).toBe(false);
    expect(classifyDesign({ labels: [], title: "x", envelope: { repository: "o/svc-a" } }, custom).value).toBe("not_applicable");
    expect(classifyDesign({ labels: [], title: "x", envelope: { repository: "o/api-a" } }, custom).value).toBe("required");
  });
});

const agents = [
  { id: "dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" },
  { id: "dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "devops", name: "DevOps", urlKey: "devops", role: "devops", status: "idle" },
];
const routeConfig = { routingRules: [], agentLabelPrefix: "agent:", deliveryAgent: "Developer", defaultAgentId: null, triageAgentId: null } as never;
const route = (labels: string[]) => resolveRoute({ labels, assignees: [], envelope: { issueState: "open", projectColumn: "Ready", repository: "o/r" } } as never, routeConfig, agents).agentId;
const NA = DESIGN_NOT_APPLICABLE_LABEL;

describe("design gate with not-applicable (routing)", () => {
  it("UI task without prototype waits at Design/UX", () => expect(route([])).toBe("dux"));
  it("UI task with accepted prototype goes to the Developer", () => expect(route(["agent:developer", "agent:design-ux:prototype-accepted"])).toBe("dev"));
  it("not-applicable never waits for a prototype", () => expect(route([NA])).toBe("dev"));
  it("not-applicable + agent:developer goes to the Developer", () => expect(route([NA, "agent:developer"])).toBe("dev"));
  it("a rejected prototype still wins (someone asked for a prototype)", () => expect(route([NA, "agent:design-ux:prototype-rejected"])).toBe("dux"));
  it("the label is a decision, not a stage: no unknown-agent warning", () => {
    const decision = resolveRoute({ labels: [NA], assignees: [], envelope: { issueState: "open", projectColumn: "Ready", repository: "o/r" } } as never, routeConfig, agents);
    expect(decision.warnings).toEqual([]);
  });
  it("moves on only with the other gates: QA, then DevOps after Security", () => {
    expect(route([NA, "agent:developer:done", "agent:qa"])).toBe("qa");
    expect(route([NA, "agent:developer:done", "agent:qa:accepted", "agent:security:accepted", "agent:devops"])).toBe("devops");
  });
});

describe("deliveryGates", () => {
  it("not-applicable + developer done + QA + Security = ready for the DevOps RC", () => {
    const g = deliveryGates([NA, "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"]);
    expect(g.readyForStaging).toBe(true);
    expect(g.missing).toEqual([]);
  });
  it("not-applicable alone does not pass the other gates", () => {
    const g = deliveryGates([NA]);
    expect(g.design).toBe(true);
    expect(g.readyForStaging).toBe(false);
    expect(g.missing).toEqual(["agent:developer:done", "agent:qa:accepted", "agent:security:accepted"]);
  });
  it("UI task without prototype misses the design gate", () => {
    const g = deliveryGates(["agent:developer:done", "agent:qa:accepted", "agent:security:accepted"]);
    expect(g.design).toBe(false);
    expect(g.readyForStaging).toBe(false);
  });
  it("UI task with only the prototype accepted misses the design gate (#632/#647)", () => {
    const g = deliveryGates(["agent:design-ux:prototype-accepted", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"]);
    expect(g.readyForStaging).toBe(false);
    expect(g.missing).toEqual(["agent:design-ux:accepted | agent:design-ux:not-applicable"]);
  });
  it("UI task with the implemented screen accepted passes", () => {
    expect(deliveryGates(["agent:design-ux:prototype-accepted", "agent:design-ux:accepted", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"]).readyForStaging).toBe(true);
  });
  it("a Design/UX rejection of the screen fails the design gate", () => {
    expect(deliveryGates(["agent:design-ux:accepted", "agent:design-ux:rejected"]).design).toBe(false);
  });
  it("a rejected prototype fails the design gate even with not-applicable", () => {
    expect(deliveryGates([NA, "agent:design-ux:prototype-rejected"]).design).toBe(false);
  });
});

// Plugin integration: label on admission, retroactive pass, human columns untouched.
AGENTS.push({ id: "agent-dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" });
const BOARD = {
  syncMode: "bidirectional",
  runMode: "symphony_compatible",
  labels: [],
  repositories: ["app", "api-orders", "ui-shop"],
  project: { number: 7, columns: ["Ready", "Working"] },
  openStatuses: ["Ready"],
  writeBack: { postBacklink: false, postProgressComments: false, postResultComment: false, projectStatus: false },
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
};

type Env = Awaited<ReturnType<typeof createEnv>>;
function ready(env: Env, number: number, title: string, repo: string, labels: string[] = [], column = "Ready") {
  const issue = env.fake.addIssue({ number, title, labels, repo });
  env.fake.setColumn(number, column, repo);
  return issue;
}
const byTitle = async (env: Env, part: string) => (await env.issues()).find((i) => i.title.includes(part));

describe("plugin applies not-applicable on admission", () => {
  it("API task without UI: label written on GitHub, routed to the Developer, explained once", async () => {
    const env = await createEnv(BOARD);
    const gh = ready(env, 1, "Order totals endpoint", "acme/api-orders");
    await env.sync();
    const issue = await byTitle(env, "Order totals");
    expect(issue?.assigneeAgentId).toBe("agent-dev");
    expect(gh.labels).toContain(NA);
    const notes = (await env.comments(issue!.id)).filter((c) => c.body.includes("Design/UX not applicable"));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain("Remaining gates: agent:developer:done, agent:qa:accepted, agent:security:accepted");
    expect(env.fake.comments.filter((c) => c.body.includes("Design/UX not applicable"))).toHaveLength(1);

    await env.sync();
    expect((await env.comments(issue!.id)).filter((c) => c.body.includes("Design/UX not applicable"))).toHaveLength(1);
    expect((await byTitle(env, "Order totals"))?.assigneeAgentId).toBe("agent-dev");
  });

  it("UI task: no label, waits at Design/UX for the prototype", async () => {
    const env = await createEnv(BOARD);
    const gh = ready(env, 2, "Checkout", "acme/ui-shop");
    await env.sync();
    expect((await byTitle(env, "Checkout"))?.assigneeAgentId).toBe("agent-dux");
    expect(gh.labels).not.toContain(NA);
  });

  it("UI task with accepted prototype goes to the Developer without the label", async () => {
    const env = await createEnv(BOARD);
    const gh = ready(env, 3, "Cart", "acme/ui-shop", ["agent:developer", "agent:design-ux:prototype-accepted"]);
    await env.sync();
    expect((await byTitle(env, "Cart"))?.assigneeAgentId).toBe("agent-dev");
    expect(gh.labels).not.toContain(NA);
  });

  it("ambiguous task is not labelled (fail-safe) and goes to Design/UX", async () => {
    const env = await createEnv(BOARD);
    const gh = ready(env, 4, "Improve things", "acme/app");
    await env.sync();
    expect((await byTitle(env, "Improve things"))?.assigneeAgentId).toBe("agent-dux");
    expect(gh.labels).not.toContain(NA);
  });

  it("admission: a task without UI queues for the Developer, not behind Design/UX (last stage)", async () => {
    const env = await createEnv({ ...BOARD, admission: { stages: ["Developer", "Design/UX"], maxOpenPerAgent: 1 } });
    ready(env, 5, "Screen A", "acme/ui-shop");
    await env.sync();
    expect((await byTitle(env, "Screen A"))?.assigneeAgentId).toBe("agent-dux");
    ready(env, 6, "Screen B", "acme/ui-shop");
    ready(env, 7, "Webhook retry", "acme/api-orders");
    await env.sync();
    expect(await byTitle(env, "Screen B")).toBeUndefined();
    expect((await byTitle(env, "Webhook retry"))?.assigneeAgentId).toBe("agent-dev");
  });

  it("does not touch a task with a person in Working", async () => {
    const env = await createEnv(BOARD);
    const gh = env.fake.addIssue({ number: 8, title: "Human job", repo: "acme/api-orders", assignees: ["luiz"] });
    env.fake.setColumn(8, "Working", "acme/api-orders");
    await env.sync();
    expect(gh.labels).not.toContain(NA);
    expect(await byTitle(env, "Human job")).toBeUndefined();
  });

  it("import_only (no outbound): no label and no virtual routing", async () => {
    const env = await createEnv({ ...BOARD, syncMode: "import_only" });
    const gh = ready(env, 9, "Read model", "acme/api-orders");
    await env.sync();
    expect(gh.labels).not.toContain(NA);
    expect((await byTitle(env, "Read model"))?.assigneeAgentId).toBe("agent-dux");
  });
});

describe("retroactive reconciliation of linked tasks", () => {
  it("a linked task held at Design/UX gets the label and moves to the Developer", async () => {
    const env = await createEnv({ ...BOARD, design: { enabled: false } });
    const gh = ready(env, 10, "Ledger export", "acme/api-orders");
    await env.sync();
    expect((await byTitle(env, "Ledger export"))?.assigneeAgentId).toBe("agent-dux");
    env.harness.setConfig(baseConfig({ ...BOARD }));
    await env.sync();
    expect(gh.labels).toContain(NA);
    expect((await byTitle(env, "Ledger export"))?.assigneeAgentId).toBe("agent-dev");
  });

  it("never labels a linked task in a human column (Backlog/Blocked/In Review)", async () => {
    const env = await createEnv({ ...BOARD, design: { enabled: false } });
    const gh = ready(env, 11, "Parked API", "acme/api-orders");
    await env.sync();
    env.fake.setColumn(11, "Backlog", "acme/api-orders");
    env.harness.setConfig(baseConfig({ ...BOARD }));
    await env.sync();
    expect(gh.labels).not.toContain(NA);
    env.fake.setColumn(11, "In Review", "acme/api-orders");
    await env.sync();
    expect(gh.labels).not.toContain(NA);
  });

  it("a label removed by a person is not added again (that is how to ask for a prototype)", async () => {
    const env = await createEnv(BOARD);
    const gh = ready(env, 12, "Batch job", "acme/api-orders");
    await env.sync();
    expect(gh.labels).toContain(NA);
    gh.labels = gh.labels.filter((l) => l !== NA).concat("agent:design-ux");
    await env.sync();
    expect(gh.labels).not.toContain(NA);
    expect((await byTitle(env, "Batch job"))?.assigneeAgentId).toBe("agent-dux");
  });
});

describe("label rename #454 (reverses #270)", () => {
  it("the label is English; the Portuguese one still passes the gate and maps to English in config", () => {
    expect(DESIGN_NOT_APPLICABLE_LABEL).toBe("agent:design-ux:not-applicable");
    expect(LEGACY_DESIGN_NOT_APPLICABLE_LABEL).toBe("agent:design-ux:design-nao-aplicavel");
    expect(deliveryGates([LEGACY_DESIGN_NOT_APPLICABLE_LABEL]).design).toBe(true);
    expect(parseDesignPolicy({ label: LEGACY_DESIGN_NOT_APPLICABLE_LABEL }).label).toBe(DESIGN_NOT_APPLICABLE_LABEL);
  });
});
