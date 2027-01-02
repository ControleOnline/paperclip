import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { applyGovernance, boardValues, parseBoard } from "../src/governance.js";
import manifest from "../src/manifest.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";

// ControleOnline fork (#45): the board comes from the governance repository.
const BOARD = {
  columns: [
    { name: "Backlog", semantics: "backlog", movedBy: ["human"] },
    { name: "Ready", semantics: "queue", movedBy: ["cto"] },
    { name: "Working", semantics: "in_progress", movedBy: ["developer"], limit: 5 },
    { name: "In Review", semantics: "review", movedBy: ["cto"] },
    { name: "Deploy", semantics: "deploy", movedBy: ["human"] },
    { name: "Blocked", semantics: "blocked", movedBy: ["human"] },
    { name: "Done", semantics: "done", movedBy: ["cto"] },
  ],
  repositories: "owner",
  admission: { maxOpenPerAgent: 1, maxWorking: 5, priority: ["p0", "critical"], exclusiveAgent: "SysAdmin", stageGate: "priority", dispatchOnPoll: true },
};

const PANEL = {
  labels: [],
  project: { number: 7 },
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
  governance: { repository: "governance", path: "board.json" },
};

describe("governance board (#45)", () => {
  it("parses the board and derives the connector values from the column semantics", () => {
    const parsed = parseBoard(BOARD);
    expect(parsed.errors).toEqual([]);
    const values = boardValues(parsed.board!, "acme");
    expect(values.openStatuses).toEqual(["ready", "working"]);
    expect(values.reopenStatuses).toEqual(["deploy"]);
    expect(values.humanWorkStatuses).toEqual(["working"]);
    expect(values.repositories).toEqual([]);
    expect(values.admission).toEqual({ maxOpenPerAgent: 1, maxWorking: 5, priority: ["p0", "critical"], exclusiveAgent: "SysAdmin", stages: [], stageGate: "priority", dispatchOnPoll: true });
    expect(parseBoard({ columns: [{ name: "Ready", semantics: "todo" }] }).board).toBeNull();
  });

  it("lets the board win over a divergent panel value and warns, unless the field is an override", () => {
    const raw = baseConfig({ ...PANEL, openStatuses: ["Backlog"] });
    const panel = parseConfig(raw).config;
    expect(panel.governance).toEqual({ repository: "acme/governance", path: "board.json", ref: null, overrides: [] });
    const board = parseBoard(BOARD).board!;

    const applied = applyGovernance(panel, board, raw, []);
    expect(applied.config.openStatuses).toEqual(["ready", "working"]);
    expect(applied.config.repositories).toEqual([]);
    expect(applied.warnings.join(" ")).toContain("panel openStatuses (backlog) is ignored");

    const overridden = applyGovernance(panel, board, raw, ["openStatuses"]);
    expect(overridden.config.openStatuses).toEqual(["backlog"]);
    expect(overridden.warnings.join(" ")).toContain("panel override of openStatuses (backlog) diverges");

    // A panel value equal to the board is not a divergence.
    const equal = { ...raw, openStatuses: ["Working", "Ready"] };
    expect(applyGovernance(parseConfig(equal).config, board, equal, []).warnings.join(" ")).not.toContain("openStatuses");
  });

  it("lets the panel Simultaneous tasks field win over the board immediately (#203)", () => {
    const raw = baseConfig({ ...PANEL, admission: { maxWorking: 4 } });
    const applied = applyGovernance(parseConfig(raw).config, parseBoard(BOARD).board!, raw, []);
    expect(applied.config.admission.maxWorking).toBe(4);
    expect(applied.config.admission.maxOpenPerAgent).toBe(1);
    expect(applied.config.admission.stageGate).toBe("priority");
  });

  it("shows the governance source in the panel", () => {
    const props = manifest.instanceConfigSchema!.properties as Record<string, { title?: string }>;
    expect(props.governance).toMatchObject({ title: "Governance board" });
  });

  it("opens a task from a board column even when the panel maps it as backlog", async () => {
    const env = await createEnv({ ...PANEL, openStatuses: ["Backlog"] });
    env.fake.files.set("acme/governance/board.json", JSON.stringify(BOARD));
    env.fake.addIssue({ number: 1, title: "Feature" });
    env.fake.setColumn(1, "Ready");
    env.fake.addIssue({ number: 2, title: "Idea" });
    env.fake.setColumn(2, "Backlog");
    await env.sync();
    const issues = await env.issues();
    expect(issues.map((i) => i.title)).toEqual([expect.stringContaining("Feature")]);
    const data = await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY });
    expect(data.health.warnings.join(" ")).toContain("is ignored; the governance board sets");
  });

  it("keeps the panel config and warns when the board cannot be read", async () => {
    const env = await createEnv({ ...PANEL, openStatuses: ["Ready"] });
    env.fake.addIssue({ number: 1, title: "Feature" });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
    const data = await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY });
    expect(data.health.warnings.join(" ")).toContain("could not read acme/governance/board.json (file not found); using the panel config");
  });
});
