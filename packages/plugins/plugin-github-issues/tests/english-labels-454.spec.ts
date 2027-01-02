import { describe, expect, it } from "vitest";
import { boardConfig } from "../src/board-machine.js";
import { DESIGN_NOT_APPLICABLE_LABEL, LEGACY_DESIGN_NOT_APPLICABLE_LABEL, deliveryGates, designGateSatisfied } from "../src/design.js";
import { englishFlowLabel, portugueseFlowLabels, toEnglishLabels } from "../src/english-labels.js";
import { normalizeIssue } from "../src/normalize.js";
import { parseConfig } from "../src/config.js";
import { AGENTS, createEnv } from "./env.js";

// paperclip#454: flow labels are English only. A Portuguese flow label is a
// deviation: the plugin reads it as the English label (the gate never drops
// while issues are migrated) and writes the fix back to GitHub once.

const NA = DESIGN_NOT_APPLICABLE_LABEL;
const PT_NA = LEGACY_DESIGN_NOT_APPLICABLE_LABEL;

describe("Portuguese to English flow-label map", () => {
  it("maps every known Portuguese flow label and leaves the rest alone", () => {
    expect(englishFlowLabel(PT_NA)).toBe(NA);
    expect(englishFlowLabel("critico")).toBe("critical");
    expect(englishFlowLabel("Crítico")).toBe("critical");
    expect(englishFlowLabel("servidor-fora")).toBe("server-down");
    expect(englishFlowLabel("incidente")).toBe("incident");
    expect(englishFlowLabel("bloco-atual")).toBe("current-block");
    expect(englishFlowLabel("agent: technical-documenter:done")).toBe("agent:technical-documenter:done");
    expect(englishFlowLabel("agent:developer:done")).toBeNull();
    expect(toEnglishLabels(["critico", "critical", "bug"])).toEqual(["critical", "bug"]);
    expect(portugueseFlowLabels(["critico", "bug", PT_NA])).toEqual(["critico", PT_NA]);
  });

  it("issues are read in English; the Portuguese labels are kept aside for the fix", () => {
    const { config } = parseConfig({ owner: "acme", repositories: ["app"], labels: [] });
    const task = normalizeIssue({ id: 1, number: 1, title: "x", state: "open", labels: [{ name: PT_NA }, { name: "critico" }] } as never, "acme/app", config as never, null, null);
    expect(task.labels).toEqual([NA, "critical"]);
    expect(task.priority).toBe(0);
    expect(task.envelope.portugueseLabels).toEqual([PT_NA, "critico"]);
  });

  it("the Portuguese not-applicable label still satisfies the design gate", () => {
    expect(designGateSatisfied([PT_NA])).toBe(true);
    expect(deliveryGates([PT_NA]).design).toBe(true);
  });

  it("board-machine critical labels are English", () => {
    expect(boardConfig().criticalLabels).toEqual(["server-down", "critical", "incident"]);
  });
});

const DUX = { id: "agent-dux", name: "Design/UX", urlKey: "design-ux", role: "designer", status: "idle" };
const extra: typeof AGENTS = AGENTS.some((a) => a.id === DUX.id) ? [] : [DUX];
const BOARD = {
  syncMode: "bidirectional",
  runMode: "symphony_compatible",
  labels: [],
  repositories: ["api-orders", "ui-shop"],
  project: { number: 7, columns: ["Ready", "Working"] },
  openStatuses: ["Ready"],
  writeBack: { postBacklink: false, postProgressComments: false, postResultComment: false, projectStatus: false },
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
};
type Env = Awaited<ReturnType<typeof createEnv>>;
function ready(env: Env, number: number, title: string, repo: string, labels: string[] = []) {
  const issue = env.fake.addIssue({ number, title, labels, repo });
  env.fake.setColumn(number, "Ready", repo);
  return issue;
}
const byTitle = async (env: Env, part: string) => (await env.issues()).find((i) => i.title.includes(part));
const labelWrites = (env: Env) => env.fake.writes().filter((r) => /\/labels(\/|$)/.test(r.url));

describe("plugin corrects Portuguese flow labels on GitHub", () => {
  it("a Portuguese label passes the gate, is replaced by the English one, once", async () => {
    const env = await createEnv(BOARD, extra);
    // A UI repository: without the design gate the task would wait at Design/UX.
    const gh = ready(env, 1, "Checkout totals", "acme/ui-shop", [PT_NA, "critico"]);
    await env.sync();
    expect((await byTitle(env, "Checkout totals"))?.assigneeAgentId).toBe("agent-dev");
    expect(gh.labels).toContain(NA);
    expect(gh.labels).toContain("critical");
    expect(gh.labels).not.toContain(PT_NA);
    expect(gh.labels).not.toContain("critico");
    // No second not-applicable decision: the label was already there (in Portuguese).
    expect(env.fake.comments.filter((c) => c.body.includes("Design/UX not applicable"))).toHaveLength(0);

    const writes = labelWrites(env).length;
    await env.sync();
    await env.sync();
    expect(labelWrites(env).length).toBe(writes);
    expect((await byTitle(env, "Checkout totals"))?.assigneeAgentId).toBe("agent-dev");
  });

  it("a linked task that later gets a Portuguese label is corrected", async () => {
    const env = await createEnv(BOARD, extra);
    const gh = ready(env, 2, "Ledger export", "acme/api-orders");
    await env.sync();
    env.fake.touch(2, { labels: [...gh.labels, "servidor-fora"] }, "acme/api-orders");
    await env.sync();
    expect(gh.labels).toContain("server-down");
    expect(gh.labels).not.toContain("servidor-fora");
  });

  it("new admissions apply only the English label", async () => {
    const env = await createEnv(BOARD, extra);
    const gh = ready(env, 3, "Order totals endpoint", "acme/api-orders");
    await env.sync();
    expect(gh.labels).toContain(NA);
    expect(gh.labels).not.toContain(PT_NA);
    const added = labelWrites(env).flatMap((r) => ((r.body as { labels?: string[] } | null)?.labels ?? []));
    expect(added).not.toContain(PT_NA);
  });

  it("import_only (no outbound): read in English, nothing written", async () => {
    const env = await createEnv({ ...BOARD, syncMode: "import_only" }, extra);
    const gh = ready(env, 4, "Screen copy", "acme/ui-shop", [PT_NA]);
    await env.sync();
    expect(gh.labels).toEqual([PT_NA]);
    expect(labelWrites(env)).toHaveLength(0);
  });
});
