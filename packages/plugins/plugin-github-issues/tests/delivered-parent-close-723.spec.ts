import { describe, expect, it } from "vitest";
import { deliveredParentComplete } from "../src/package-completion.js";
import { createEnv } from "./env.js";

// agents-brain-community#723 (api-platform-integration#455): the parent's own
// delivery was in production (agent:devops:production, card in Done) and it
// stayed open on purpose while sub-issues were open. Nothing closed it once
// the last sub-issue closed. The plugin now closes it as completed.
const config = {
  syncMode: "bidirectional",
  labels: [],
  repositories: ["app"],
  project: { owner: "acme", number: 7, columns: ["Ready", "Working"] },
  openStatuses: ["Ready", "Working"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
};

const OPTIONS = ["Backlog", "Ready", "Working", "In Review", "Deploy", "Done"].map((name) => ({ id: `opt-${name.toLowerCase().replace(/ /g, "-")}`, name }));

async function setup(overrides: Record<string, unknown> = {}) {
  const env = await createEnv({ ...config, ...overrides });
  env.fake.projectOptions = OPTIONS;
  return env;
}

type Env = Awaited<ReturnType<typeof setup>>;

function seedParent(env: Env, opts: { labels?: string[]; body?: string } = {}): void {
  env.fake.addIssue({ number: 455, title: "Webhooks parent", body: opts.body ?? "Entrega dos webhooks.", labels: opts.labels ?? ["agent:devops:production"] });
  env.fake.setColumn(455, "Done");
  for (const n of [490, 491]) {
    env.fake.addIssue({ number: n, title: `Webhook child ${n}`, labels: ["agent:qa"] });
    env.fake.linkSubIssue(n, 455);
    env.fake.setColumn(n, "Ready");
  }
}

function state(env: Env, number: number): string {
  return env.fake.byNumber("acme/app", number).state;
}

describe("agents-brain-community#723 delivered parent closes with its last sub-issue", () => {
  it("closing the last of 2 children closes the parent as completed, with a comment", async () => {
    const env = await setup();
    seedParent(env);
    env.fake.touch(490, { state: "closed" });
    await env.sync();
    // One child still open: the parent stays open.
    expect(state(env, 455)).toBe("open");
    expect(env.fake.postedComments(455).map((c) => c.body).join("\n")).not.toContain("regra automática");

    env.fake.touch(491, { state: "closed" });
    await env.sync();
    const parent = env.fake.byNumber("acme/app", 455);
    expect(parent.state).toBe("closed");
    expect(parent.state_reason).toBe("completed");
    const note = env.fake.postedComments(455).map((c) => c.body).join("\n");
    expect(note).toContain("agent:devops:production");
    expect(note).toContain("todas as 2 sub-issues estão fechadas");
  });

  it("a parent without agent:devops:production stays open", async () => {
    const env = await setup();
    seedParent(env, { labels: ["agent:devops"] });
    for (const n of [490, 491]) env.fake.touch(n, { state: "closed" });
    await env.sync();
    expect(state(env, 455)).toBe("open");
  });

  it("a pending infra checklist item in the body keeps the parent open", async () => {
    const env = await setup();
    seedParent(env, { body: "Infra:\n- [x] DNS\n- [ ] prova com pedido real" });
    for (const n of [490, 491]) env.fake.touch(n, { state: "closed" });
    await env.sync();
    expect(state(env, 455)).toBe("open");
  });

  it("is off when outbound is not allowed", async () => {
    const env = await setup({ syncMode: "import_only" });
    seedParent(env);
    for (const n of [490, 491]) env.fake.touch(n, { state: "closed" });
    await env.sync();
    expect(state(env, 455)).toBe("open");
  });
});

describe("agents-brain-community#723 deliveredParentComplete", () => {
  const base = { state: "open", labels: [{ name: "agent:devops:production" }], body: "", sub_issues_summary: { total: 2, completed: 2 } };

  it("true only for an open production parent with every child closed and no open checklist item", () => {
    expect(deliveredParentComplete(base)).toBe(true);
    expect(deliveredParentComplete({ ...base, labels: ["Agent:DevOps:Production"] })).toBe(true);
    expect(deliveredParentComplete({ ...base, body: "- [x] done\n* [X] also done" })).toBe(true);
    expect(deliveredParentComplete({ ...base, state: "closed" })).toBe(false);
    expect(deliveredParentComplete({ ...base, sub_issues_summary: { total: 2, completed: 1 } })).toBe(false);
    expect(deliveredParentComplete({ ...base, sub_issues_summary: { total: 0, completed: 0 } })).toBe(false);
    expect(deliveredParentComplete({ ...base, sub_issues_summary: null })).toBe(false);
    expect(deliveredParentComplete({ ...base, labels: [] })).toBe(false);
    expect(deliveredParentComplete({ ...base, body: "text\n  - [ ] pending" })).toBe(false);
    expect(deliveredParentComplete({ ...base, body: "1. [ ] pending" })).toBe(false);
  });
});
