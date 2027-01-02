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

  it("does not count a todo whose card sits in a human column against maxOpenPerAgent (#691)", async () => {
    const env = await createEnv({ ...BOARD, openStatuses: ["Ready", "Blocked"], admission: { maxOpenPerAgent: 1 } });
    await ready(env, 1, "Parked");
    await env.sync();
    const [parked] = await env.issues();
    env.fake.setColumn(1, "Blocked");
    await env.sync();
    // The card stays todo in Paperclip while a person holds it in Blocked.
    await env.updateIssue(parked!.id, { status: "todo" });
    await ready(env, 2, "Next");
    await env.sync();
    const titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("Next"))).toBe(true);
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

// #203 (owner spec, 2026-12-25): maxWorking counts the deduplicated union of
// every card in the Working column (any internal status) and live todo /
// in_progress tasks outside Working that can still enter it. Deploy never
// counts, whatever routed it; the exclusive agent (SysAdmin) is outside.
describe("maxWorking counts the Working column (#203)", () => {
  const CAP = { maxWorking: 5, stageGate: "priority" };
  const DAY = 86_400_000;

  /** Imports cards [from..to] from Ready and moves them to Working. */
  async function working(env: Awaited<ReturnType<typeof createEnv>>, from: number, to: number, labels: string[] = ["paperclip"]) {
    for (let n = from; n <= to; n += 1) await ready(env, n, `Working ${n}`, labels);
    await env.sync();
    for (let n = from; n <= to; n += 1) env.fake.setColumn(n, "Working");
    await env.sync();
  }
  const byTitle = async (env: Awaited<ReturnType<typeof createEnv>>, title: string) =>
    (await env.issues()).find((i) => i.title.includes(title));

  // paperclip#451 (Luiz, 02/01): the cap counts executions, not cards. A
  // Working card whose task is done is not an execution; a blocked one still is.
  it("5 cards in Working: a done one frees its slot, a blocked one keeps it", async () => {
    const env = await createEnv({ ...BOARD, admission: CAP });
    await working(env, 1, 5);
    expect(await env.issues()).toHaveLength(5);
    await env.updateIssue((await byTitle(env, "Working 1"))!.id, { status: "done" });
    await env.updateIssue((await byTitle(env, "Working 2"))!.id, { status: "blocked" });
    await ready(env, 6, "New task");
    await env.sync();
    expect(await byTitle(env, "New task")).toBeTruthy();
    await ready(env, 7, "Second new task");
    await env.sync();
    expect(await byTitle(env, "Second new task")).toBeUndefined();
  });

  // paperclip#348 rule: a todo parked on a future monitor occupies neither the
  // cap nor the queue. Live deadlock of 2026-12-26: a tracker card (ui-products#80)
  // parked in Working waiting on its sub-issues held the slot they needed.
  it("a Working card parked on a future monitor frees its slot for a Ready sub-issue", async () => {
    const env = await createEnv({ ...BOARD, wakeDebounceSeconds: 0, admission: { ...CAP, dispatchOnPoll: true } });
    await working(env, 1, 5);
    const tracker = (await byTitle(env, "Working 1"))!;
    await env.updateIssue(tracker.id, { status: "todo", monitorNextCheckAt: new Date(Date.now() + DAY) });
    await ready(env, 6, "Sub-issue");
    env.wake.mockClear();
    await env.sync();
    const sub = await byTitle(env, "Sub-issue");
    expect(sub).toBeTruthy();
    // The parked tracker is not woken; the sub-issue is.
    const woken = env.wake.mock.calls.map((c) => c[0]);
    expect(woken).not.toContain(tracker.id);
    await ready(env, 7, "Second new task");
    await env.sync();
    // Back at the cap (4 live in Working + the sub-issue): no further admission.
    expect(await byTitle(env, "Second new task")).toBeUndefined();
  });

  // paperclip#348 rule: a card the board already moved out of Working (task
  // done, issue closed, card in Done) frees its slot even when the closed issue
  // never comes back through the inbound poll. Live deadlock of 2026-12-26:
  // abc#630, abc#647 and paperclip#311 were Done in GitHub but their stored
  // column stayed Working and filled the cap of 5.
  it("a done task whose closed card left Working frees its slot", async () => {
    const env = await createEnv({ ...BOARD, admission: CAP });
    await working(env, 1, 5);
    const finished = (await byTitle(env, "Working 1"))!;
    await env.updateIssue(finished.id, { status: "done" });
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    env.fake.setColumn(1, "Done");
    await env.sync();
    await ready(env, 6, "New task");
    await env.sync();
    expect(await byTitle(env, "New task")).toBeTruthy();
  });

  it("a cancelled task frees its Working slot even if its card is gone", async () => {
    const env = await createEnv({ ...BOARD, admission: CAP });
    await working(env, 1, 5);
    const dropped = (await byTitle(env, "Working 1"))!;
    await env.updateIssue(dropped.id, { status: "cancelled" });
    env.fake.remove(1);
    await env.sync();
    await ready(env, 6, "New task");
    await env.sync();
    expect(await byTitle(env, "New task")).toBeTruthy();
  });

  it("the parked card holds a slot again once its monitor is due", async () => {
    const env = await createEnv({ ...BOARD, admission: CAP });
    await working(env, 1, 5);
    const tracker = (await byTitle(env, "Working 1"))!;
    await env.updateIssue(tracker.id, { status: "todo", monitorNextCheckAt: new Date(Date.now() - 1000) });
    await ready(env, 6, "New task");
    await env.sync();
    expect(await byTitle(env, "New task")).toBeUndefined();
  });

  it("4 in Working + a Deploy card routed by label admit", async () => {
    const env = await createEnv({ ...BOARD, admission: CAP });
    await ready(env, 5, "Publish", ["paperclip", "agent:qa"]);
    await working(env, 1, 4);
    env.fake.setColumn(5, "Deploy");
    await env.sync();
    expect((await byTitle(env, "Publish"))!.status).toBe("todo");
    await ready(env, 6, "New task");
    await env.sync();
    expect(await byTitle(env, "New task")).toBeTruthy();
  });

  it("4 in Working + Ready done/blocked/monitor admit", async () => {
    const env = await createEnv({ ...BOARD, admission: CAP });
    await working(env, 1, 4);
    const patches: Record<string, unknown>[] = [{ status: "done" }, { status: "blocked" }, { monitorNextCheckAt: new Date(Date.now() + DAY) }];
    for (const [index, patch] of patches.entries()) {
      await ready(env, 5 + index, `Ready ${5 + index}`);
      await env.sync();
      const issue = await byTitle(env, `Ready ${5 + index}`);
      expect(issue).toBeTruthy();
      await env.updateIssue(issue!.id, patch);
    }
    await ready(env, 8, "New task");
    await env.sync();
    expect(await byTitle(env, "New task")).toBeTruthy();
  });

  it("4 in Working + 1 live Ready todo defer a new admission, and the Ready one is dispatched", async () => {
    // No wake debounce: the import wake must not swallow the dispatch wake.
    const env = await createEnv({ ...BOARD, wakeDebounceSeconds: 0, admission: { ...CAP, dispatchOnPoll: true } });
    await working(env, 1, 4, ["paperclip", "agent:qa"]);
    env.wake.mockClear();
    await ready(env, 5, "Ready task");
    await ready(env, 6, "New task");
    await env.sync();
    const queued = await byTitle(env, "Ready task");
    expect(queued).toBeTruthy();
    expect(await byTitle(env, "New task")).toBeUndefined();
    const dispatched = env.wake.mock.calls
      .filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:"))
      .map((c) => c[0]);
    expect(dispatched).toContain(queued!.id);
  });

  it("the exclusive agent in Working does not hold the others", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxWorking: 1, stageGate: "priority", exclusiveAgent: "QA" } });
    await working(env, 1, 1, ["paperclip", "agent:qa"]);
    expect((await byTitle(env, "Working 1"))!.assigneeAgentId).toBe("agent-qa");
    await ready(env, 2, "Developer task");
    await env.sync();
    expect(await byTitle(env, "Developer task")).toBeTruthy();
  });
});
