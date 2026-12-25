import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// Lean admission (#187, #189): priority order, an exclusive agent that stops new
// admissions while it works, and a per-agent limit. The rest stays in GitHub.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [{ kind: "label", match: "agent:qa", agentId: "agent-qa" }],
};
const BOARD = { runMode: "symphony_compatible", project: { number: 7 }, openStatuses: ["Ready"], routing };

async function ready(env: Awaited<ReturnType<typeof createEnv>>, number: number, title: string, labels: string[] = ["paperclip"]) {
  env.fake.addIssue({ number, title, labels });
  env.fake.setColumn(number, "Ready");
}

describe("lean admission", () => {
  it("admits at most maxOpenPerAgent open tasks per agent and the next one when a slot frees", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1 } });
    await ready(env, 1, "First");
    await ready(env, 2, "Second");
    await ready(env, 3, "Third");
    await env.sync();
    expect(await env.issues()).toHaveLength(1);

    const [first] = await env.issues();
    await env.updateIssue(first!.id, { status: "done" });
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });

  it("gives the free slot to the highest priority task", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, priority: ["governanca"] } });
    await ready(env, 1, "Feature");
    await ready(env, 2, "[governanca] Rule");
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    expect(issues[0]!.title).toContain("[governanca] Rule");
  });

  it("admits nothing for other agents while the exclusive agent has a task in progress", async () => {
    const env = await createEnv({ ...BOARD, admission: { exclusiveAgent: "QA" } });
    await ready(env, 1, "QA task", ["paperclip", "agent:qa"]);
    await env.sync();
    const [qaTask] = await env.issues();
    expect(qaTask!.assigneeAgentId).toBe("agent-qa");
    // Live work (#280): in_progress with an execution. A dead in_progress
    // task nobody runs no longer freezes admission for everyone.
    await env.updateIssue(qaTask!.id, { status: "in_progress", executionRunId: "run-1" });

    await ready(env, 2, "Developer task");
    await ready(env, 3, "Another QA task", ["paperclip", "agent:qa"]);
    await env.sync();
    const titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("Developer task"))).toBe(false);
    expect(titles.some((t) => t.includes("Another QA task"))).toBe(true);
    expect((await env.issues()).find((i) => i.id === qaTask!.id)!.status).toBe("in_progress");

    await env.updateIssue(qaTask!.id, { status: "done" });
    await env.sync();
    expect((await env.issues()).some((i) => i.title.includes("Developer task"))).toBe(true);
  });

  it("caps live tasks globally with maxWorking while stages run in parallel", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, maxWorking: 1, stages: ["QA", "Developer"], stageGate: "priority" } });
    await ready(env, 1, "Developer task");
    await ready(env, 2, "QA task", ["paperclip", "agent:qa"]);
    await env.sync();
    expect(await env.issues()).toHaveLength(1);

    const [first] = await env.issues();
    await env.updateIssue(first!.id, { status: "done" });
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });

  it("counts an in_progress task between gates toward maxWorking (#203)", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, maxWorking: 1, stageGate: "priority" } });
    await ready(env, 1, "Developer task");
    await env.sync();
    const [first] = await env.issues();
    // Working between gates: in_progress with no live run still occupies the
    // Working column until In Review, so it counts toward the global cap.
    await env.updateIssue(first!.id, { status: "in_progress" });
    await ready(env, 2, "QA task", ["paperclip", "agent:qa"]);
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
  });

  it("a todo parked on a future monitor does not occupy maxWorking (#203)", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, maxWorking: 1, stageGate: "priority" } });
    await ready(env, 1, "Developer task");
    await env.sync();
    const [first] = await env.issues();
    await env.updateIssue(first!.id, { monitorNextCheckAt: new Date(Date.now() + 86_400_000) });
    await ready(env, 2, "QA task", ["paperclip", "agent:qa"]);
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });

  it("changes nothing without admission settings", async () => {
    const env = await createEnv(BOARD);
    await ready(env, 1, "First");
    await ready(env, 2, "Second");
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });
});
