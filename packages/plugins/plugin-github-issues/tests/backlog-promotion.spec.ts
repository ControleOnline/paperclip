import { describe, expect, it } from "vitest";
import { AGENTS, COMPANY, createEnv } from "./env.js";

// #262: with Ready and Working empty and no agent running (In Review and
// Deploy do not count, owner rule of 19/12), one
// package (a GitHub sub-issue tree) moves from Backlog to Ready, governance
// repositories first. Any card in a watched column stops the promotion.
const config = {
  syncMode: "bidirectional",
  labels: [],
  repositories: [],
  project: { owner: "acme", number: 7, columns: ["Ready", "Working"] },
  openStatuses: ["Ready"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
  backlogPromotion: { enabled: true, firstRepositories: ["acme/governance"] },
};

const OPTIONS = ["Backlog", "Ready", "Working", "In Review", "Deploy", "Done"].map((name) => ({ id: `opt-${name.toLowerCase().replace(/ /g, "-")}`, name }));

async function setup(overrides: Record<string, unknown> = {}) {
  const env = await createEnv({ ...config, ...overrides });
  env.fake.projectOptions = OPTIONS;
  return env;
}

function column(env: Awaited<ReturnType<typeof setup>>, number: number, repo?: string): string | undefined {
  return env.fake.columns.get(env.fake.byNumber(repo ?? "acme/app", number).node_id);
}

describe("backlog package promotion", () => {
  it("moves the governance package first when Ready and Working are empty", async () => {
    const env = await setup({ repositories: ["app", "governance"] });
    env.fake.addIssue({ number: 1, title: "Old product task" });
    env.fake.setColumn(1, "Backlog");
    env.fake.addIssue({ number: 5, title: "Governance task", repo: "acme/governance" });
    env.fake.setColumn(5, "Backlog", "acme/governance");
    env.fake.addIssue({ number: 9, title: "Shipped", labels: [] });
    env.fake.setColumn(9, "Deploy");
    await env.sync();
    expect(column(env, 5, "acme/governance")).toBe("Ready");
    expect(column(env, 1)).toBe("Backlog");
    expect(column(env, 9)).toBe("Deploy");
    const note = env.fake.postedComments(5, "acme/governance");
    expect(note).toHaveLength(1);
    expect(note[0]!.body).toContain("Promovida de Backlog para Ready em 2026-12-04T12:10:00.000Z");
    expect(note[0]!.body).toContain("pacote de 1 tarefa");
    // The next sync imports it; nothing else is promoted while Ready has a card.
    await env.sync();
    expect(column(env, 1)).toBe("Backlog");
    expect((await env.issues()).map((i) => i.title).join()).toContain("Governance task");
  });

  it("promotes nothing while any watched column has a card", async () => {
    for (const busy of ["Ready", "Working"]) {
      const env = await setup();
      env.fake.addIssue({ number: 1, title: "Waiting" });
      env.fake.setColumn(1, "Backlog");
      env.fake.addIssue({ number: 2, title: "Busy" });
      env.fake.setColumn(2, busy);
      await env.sync();
      expect(column(env, 1)).toBe("Backlog");
      expect(env.fake.postedComments(1)).toHaveLength(0);
    }
  });

  it("still promotes with cards in In Review or Deploy (owner rule of 19/12)", async () => {
    for (const other of ["In Review", "Deploy"]) {
      const env = await setup();
      env.fake.addIssue({ number: 1, title: "Waiting" });
      env.fake.setColumn(1, "Backlog");
      env.fake.addIssue({ number: 2, title: "Elsewhere" });
      env.fake.setColumn(2, other);
      await env.sync();
      expect(column(env, 1)).toBe("Ready");
    }
  });

  it("promotes nothing while an agent is running", async () => {
    const env = await setup();
    env.harness.seed({ agents: [{ ...AGENTS[0]!, id: "agent-busy", name: "Busy", urlKey: "busy", status: "running", companyId: COMPANY } as never] });
    env.fake.addIssue({ number: 1, title: "Waiting" });
    env.fake.setColumn(1, "Backlog");
    await env.sync();
    expect(column(env, 1)).toBe("Backlog");
  });

  it("picking a sub-issue brings the parent and every sub-issue, of any depth", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 10, title: "Parent" });
    env.fake.addIssue({ number: 11, title: "Child A" });
    env.fake.addIssue({ number: 12, title: "Child B" });
    env.fake.addIssue({ number: 13, title: "Grandchild" });
    env.fake.addIssue({ number: 14, title: "Child done", state: "closed" });
    env.fake.addIssue({ number: 15, title: "Child deploying" });
    env.fake.addIssue({ number: 16, title: "Child off the board" });
    env.fake.addIssue({ number: 20, title: "Unrelated newer" });
    for (const child of [11, 12, 14, 15, 16]) env.fake.setParent(child, 10);
    env.fake.setParent(13, 12);
    // The oldest Backlog card is a sub-issue; the parent sits in Backlog too.
    env.fake.touch(11, { created_at: "2020-01-01T00:00:00.000Z" });
    for (const n of [10, 11, 12, 13, 14, 20]) env.fake.setColumn(n, "Backlog");
    env.fake.setColumn(15, "Deploy");
    await env.sync();
    for (const n of [10, 11, 12, 13]) expect(column(env, n)).toBe("Ready");
    expect(column(env, 14)).toBe("Backlog");
    expect(column(env, 15)).toBe("Deploy");
    expect(column(env, 20)).toBe("Backlog");
    // QA #262: only Backlog cards move; the rule never adds an issue to the board.
    expect(column(env, 16)).toBeUndefined();
    expect(env.fake.projectAdds).toEqual([]);
    expect(env.fake.postedComments(16)).toHaveLength(0);
    expect(env.fake.postedComments(15)).toHaveLength(0);
    expect(env.fake.postedComments(13)[0]!.body).toContain("pacote acme/app#10 com 4 tarefas");
  });

  it("picking the parent brings all its sub-issues", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 30, title: "Parent" });
    const children = Array.from({ length: 12 }, (_, i) => 31 + i);
    for (const n of children) {
      env.fake.addIssue({ number: n, title: `Child ${n}` });
      env.fake.setParent(n, 30);
      env.fake.setColumn(n, "Backlog");
    }
    env.fake.setColumn(30, "Backlog");
    env.fake.touch(30, { created_at: "2020-01-01T00:00:00.000Z" });
    await env.sync();
    for (const n of [30, ...children]) expect(column(env, n)).toBe("Ready");
  });

  it("is off unless enabled", async () => {
    const env = await setup({ backlogPromotion: { enabled: false } });
    env.fake.addIssue({ number: 1, title: "Waiting" });
    env.fake.setColumn(1, "Backlog");
    await env.sync();
    expect(column(env, 1)).toBe("Backlog");
    expect(env.fake.postedComments(1)).toHaveLength(0);
  });

  it("reads the columns from the governance board semantics", async () => {
    const env = await setup({
      backlogPromotion: undefined,
      openStatuses: [],
      governance: { repository: "acme/governance", path: "board.json" },
    });
    env.fake.files.set("acme/governance/board.json", JSON.stringify({
      columns: [
        { name: "Backlog", semantics: "backlog" },
        { name: "Ready", semantics: "queue" },
        { name: "Working", semantics: "in_progress" },
        { name: "In Review", semantics: "review" },
        { name: "Deploy", semantics: "deploy" },
      ],
      repositories: ["app"],
      backlogPromotion: { enabled: true },
    }));
    env.fake.addIssue({ number: 1, title: "Waiting" });
    env.fake.setColumn(1, "Backlog");
    env.fake.addIssue({ number: 2, title: "Working" });
    env.fake.setColumn(2, "Working");
    await env.sync();
    expect(column(env, 1)).toBe("Backlog");
    // In Review and Deploy do not hold the promotion back (owner, 19/12).
    env.fake.setColumn(2, "In Review");
    await env.sync();
    expect(column(env, 1)).toBe("Ready");
  });
});
