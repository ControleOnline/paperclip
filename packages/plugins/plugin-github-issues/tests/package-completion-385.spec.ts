import { describe, expect, it } from "vitest";
import { boardConfig, checkInvariants, type BoardItem, type BoardState } from "../src/board-machine.js";
import { admittedColumns, firstStageLabel, openedByAgent } from "../src/package-completion.js";
import { parseBacklogPromotion } from "../src/backlog-promotion.js";
import { createEnv } from "./env.js";
import { SERVICE_LOGIN } from "./fake-github.js";

// paperclip#385 (app-community#2255): the parent was admitted (Ready, parked
// in_review with the Developer) and its agent opened 11 sub-issues in Backlog
// with no stage label. The idle-board promotion (#262/#499) never ran with
// Ready full, so the children waited forever. Children an agent opened under
// an admitted parent now join it on any board load, with their first stage label.
const config = {
  syncMode: "bidirectional",
  labels: [],
  repositories: ["app", "report", "ui-default", "ui-report"],
  project: { owner: "acme", number: 7, columns: ["Ready", "Working"] },
  openStatuses: ["Ready", "Working"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
  backlogPromotion: { enabled: true },
  agentLogins: ["dev-agent"],
};

const OPTIONS = ["Backlog", "Ready", "Working", "In Review", "Deploy", "Done"].map((name) => ({ id: `opt-${name.toLowerCase().replace(/ /g, "-")}`, name }));
const AGENT = "app/cto-controle-online";

async function setup(overrides: Record<string, unknown> = {}) {
  const env = await createEnv({ ...config, ...overrides });
  env.fake.projectOptions = OPTIONS;
  return env;
}

type Env = Awaited<ReturnType<typeof setup>>;

function column(env: Env, number: number, repo = "acme/app"): string | undefined {
  return env.fake.columns.get(env.fake.byNumber(repo, number).node_id);
}

function labels(env: Env, number: number, repo = "acme/app"): string[] {
  return env.fake.byNumber(repo, number).labels;
}

/** The app-community#2255 shape: 11 agent-created children across 4 repositories. */
const CHILDREN: Array<{ repo: string; number: number; title: string; labels?: string[] }> = [
  { repo: "acme/report", number: 21, title: "Report API endpoint A" },
  { repo: "acme/report", number: 22, title: "Report API endpoint B" },
  { repo: "acme/report", number: 23, title: "Report API endpoint C" },
  { repo: "acme/ui-default", number: 99, title: "Shared component" },
  { repo: "acme/ui-report", number: 15, title: "Report screen" },
  ...[2285, 2286, 2287, 2288, 2289, 2290].map((number) => ({ repo: "acme/app", number, title: `[#2255 bloco ${number - 2280}] Painel`, labels: ["enhancement", "agent:design-ux:prototype-accepted"] })),
];

function seedPackage(env: Env, parentColumn: string): void {
  env.fake.addIssue({ number: 2255, title: "Parent package", labels: ["agent:developer", "agent:design-ux:prototype-accepted"], author: AGENT });
  env.fake.setColumn(2255, parentColumn);
  // Copy the labels: the fake stores the array by reference, and an earlier
  // test adding agent:developer must not leak into the next one.
  for (const child of CHILDREN) {
    env.fake.addIssue({ number: child.number, repo: child.repo, title: child.title, labels: [...(child.labels ?? [])], author: AGENT });
    env.fake.linkSubIssue(child.number, 2255, child.repo, "acme/app");
    env.fake.setColumn(child.number, "Backlog", child.repo);
  }
  // Ready is never empty: the idle-board promotion cannot run.
  env.fake.addIssue({ number: 500, title: "Unrelated queued work" });
  env.fake.setColumn(500, "Ready");
  env.fake.addIssue({ number: 501, title: "Unrelated backlog work", author: AGENT });
  env.fake.setColumn(501, "Backlog");
}

describe("paperclip#385 admitted package completion", () => {
  it("moves the 11 children of app-community#2255 to Ready with their first stage label while Ready is busy", async () => {
    const env = await setup();
    seedPackage(env, "Ready");
    await env.sync();
    for (const child of CHILDREN) expect(column(env, child.number, child.repo)).toBe("Ready");
    // Prototype accepted -> Developer; UI repository without prototype -> Design/UX; no UI -> Developer.
    for (const n of [2285, 2290]) expect(labels(env, n)).toContain("agent:developer");
    expect(labels(env, 15, "acme/ui-report")).toContain("agent:design-ux");
    expect(labels(env, 99, "acme/ui-default")).toContain("agent:design-ux");
    expect(labels(env, 21, "acme/report")).toContain("agent:design-ux");
    const note = env.fake.postedComments(2285)[0]!.body;
    expect(note).toContain("a mãe acme/app#2255 já foi admitida");
    expect(note).toContain("agent:developer");
    // A loose backlog card is not part of any admitted package.
    expect(column(env, 501)).toBe("Backlog");
  });

  it("completes the package when the parent is in Working or In Review", async () => {
    for (const parentColumn of ["Working", "In Review"]) {
      const env = await setup();
      seedPackage(env, parentColumn);
      await env.sync();
      expect(column(env, 2285)).toBe("Ready");
    }
  });

  it("leaves the children in Backlog while the parent is itself in Backlog or Deploy", async () => {
    for (const parentColumn of ["Backlog", "Deploy"]) {
      const env = await setup();
      // Ready stays busy (#500), so the idle-board promotion cannot run either.
      seedPackage(env, parentColumn);
      await env.sync();
      expect(column(env, 2285)).toBe("Backlog");
      expect(labels(env, 2285)).not.toContain("agent:developer");
    }
  });

  it("R10: a child a person opened stays in Backlog untouched", async () => {
    const env = await setup();
    seedPackage(env, "Ready");
    env.fake.addIssue({ number: 3000, title: "Person's idea", author: "kim" });
    env.fake.linkSubIssue(3000, 2255);
    env.fake.setColumn(3000, "Backlog");
    await env.sync();
    expect(column(env, 3000)).toBe("Backlog");
    expect(labels(env, 3000)).toEqual([]);
    expect(env.fake.postedComments(3000)).toHaveLength(0);
  });

  it("keeps a stage label the child already carries", async () => {
    const env = await setup();
    seedPackage(env, "Ready");
    env.fake.touch(21, { labels: ["agent:qa"] }, "acme/report");
    await env.sync();
    expect(column(env, 21, "acme/report")).toBe("Ready");
    expect(labels(env, 21, "acme/report")).toEqual(["agent:qa"]);
  });

  it("is off with completeAdmitted false or the promotion disabled", async () => {
    for (const backlogPromotion of [{ enabled: true, completeAdmitted: false }, { enabled: false }]) {
      const env = await setup({ backlogPromotion });
      seedPackage(env, "Ready");
      await env.sync();
      expect(column(env, 2285)).toBe("Backlog");
    }
  });

  it("item 3: the parent left in_review returns to todo with a wake once every child is closed", async () => {
    const env = await setup();
    seedPackage(env, "Ready");
    await env.sync();
    const parent = (await env.issues()).find((i) => i.title.includes("Parent package"))!;
    expect(parent).toBeDefined();
    await env.updateIssue(parent.id, { status: "in_review" });
    // Not complete yet: nothing happens.
    await env.sync();
    expect((await env.issues()).find((i) => i.id === parent.id)!.status).toBe("in_review");
    for (const child of CHILDREN) env.fake.touch(child.number, { state: "closed" }, child.repo);
    env.fake.touch(2255, {});
    env.wake.mockClear();
    await env.sync();
    const after = (await env.issues()).find((i) => i.id === parent.id)!;
    expect(after.status).toBe("todo");
    expect((await env.comments(parent.id)).map((c) => c.body).join("\n")).toContain("The package is complete");
    expect(env.wake.mock.calls.some(([id, , opts]) => id === parent.id && (opts as { reason?: string })?.reason === "package_children_done")).toBe(true);
    // Once per completed set.
    await env.updateIssue(parent.id, { status: "in_review" });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === parent.id)!.status).toBe("in_review");
  });
});

describe("paperclip#385 pure helpers", () => {
  const cfg = { agentLogins: ["dev-agent"], serviceAccountLogin: SERVICE_LOGIN };

  it("openedByAgent: bots, agent logins and the connector account; never a person", () => {
    expect(openedByAgent({ author: { login: "cto-controle-online", isBot: true } }, cfg)).toBe(true);
    expect(openedByAgent({ author: { login: "renovate[bot]", isBot: false } }, cfg)).toBe(true);
    expect(openedByAgent({ author: { login: "Dev-Agent", isBot: false } }, cfg)).toBe(true);
    expect(openedByAgent({ author: { login: SERVICE_LOGIN, isBot: false } }, cfg)).toBe(true);
    expect(openedByAgent({ author: { login: "kim", isBot: false } }, cfg)).toBe(false);
    expect(openedByAgent({ author: null }, cfg)).toBe(false);
  });

  it("firstStageLabel: Design/UX only for UI without an accepted prototype", () => {
    const design = undefined as never;
    expect(firstStageLabel({ labels: ["agent:design-ux:prototype-accepted"], title: "Painel", repository: "acme/app" }, { design })).toBe("agent:developer");
    expect(firstStageLabel({ labels: [], title: "Painel de vendas", repository: "acme/app" }, { design })).toBe("agent:design-ux");
    expect(firstStageLabel({ labels: [], title: "Endpoint", repository: "acme/api-report" }, { design })).toBe("agent:developer");
    expect(firstStageLabel({ labels: ["agent:security"], title: "x", repository: "acme/app" }, { design })).toBeNull();
  });

  it("admittedColumns: queue, watched and In Review, never the backlog", () => {
    expect(admittedColumns({ backlogPromotion: parseBacklogPromotion({ enabled: true }, "acme") }).sort()).toEqual(["in review", "ready", "working"]);
  });

  it("R10 audit: a child of an admitted parent may enter Ready with a stage label on a busy board", () => {
    const item = (number: number, column: string, extra: Partial<BoardItem> = {}): BoardItem => ({ repository: "acme/app", number, state: "open", column, labels: [], task: null, ...extra });
    const before: BoardState = { now: "2026-12-28T12:00:00.000Z", items: [item(1, "ready"), item(2, "backlog", { parentKey: "acme/app#1" }), item(3, "ready"), item(4, "backlog")] };
    const after: BoardState = { ...before, items: [before.items[0]!, item(2, "ready", { parentKey: "acme/app#1", labels: ["agent:developer"] }), before.items[2]!, item(4, "ready")] };
    const violations = checkInvariants(before, after, boardConfig({ backlogPromotion: { enabled: true } }));
    // Only R10 is under test; the fixture leaves Working empty, which R08 reports separately.
    const r10 = violations.filter((v) => v.ruleId.startsWith("R10"));
    expect(r10.map((v) => v.key)).toEqual(["acme/app#4"]);
  });
});
