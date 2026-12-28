import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// #280: the board moves by itself. Stages order admission/dispatch instead of
// serializing every agent behind the earlier one, dead in_progress work does
// not count as busy, idle agents with a queue are woken on poll, a worker
// hand-on moves Working from the columns it may start from (never Backlog/
// Blocked/In Review), and the DevOps hand-off moves In Review only with the
// delivery gates on the issue. QA stands in for DevOps in the guard tests.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [{ kind: "label", match: "agent:qa", agentId: "agent-qa" }],
};
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy"];
const OPTIONS = [...COLUMNS, "Backlog", "Blocked", "Done"].map((name) => ({ id: `opt-${name}`, name }));

async function ready(env: Awaited<ReturnType<typeof createEnv>>, number: number, title: string, labels: string[] = ["paperclip"], column = "Ready") {
  env.fake.addIssue({ number, title, labels });
  env.fake.setColumn(number, column);
}

describe("admission stageGate priority (#280)", () => {
  it("admits every agent in parallel, ordered by stage", async () => {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      admission: { stages: ["QA", "Developer"], stageGate: "priority", maxOpenPerAgent: 1 },
    });
    env.fake.projectOptions = OPTIONS;
    await ready(env, 1, "New feature");
    await ready(env, 2, "Waiting for QA", ["paperclip", "agent:qa"]);
    await env.sync();
    const titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("Waiting for QA"))).toBe(true);
    expect(titles.some((t) => t.includes("New feature"))).toBe(true);
  });

  it("a dead in_progress task does not hold later stages (pipeline)", async () => {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      admission: { stages: ["QA", "Developer"], maxOpenPerAgent: 1 },
    });
    env.fake.projectOptions = OPTIONS;
    await ready(env, 1, "Waiting for QA", ["paperclip", "agent:qa"]);
    await env.sync();
    const qa = (await env.issues())[0]!;
    // in_progress with no live execution/checkout: nobody is running it.
    await env.harness.ctx.issues.update(qa.id, { status: "in_progress" } as never, "co-1");
    await ready(env, 2, "New feature");
    await env.sync();
    expect((await env.issues()).some((i) => i.title.includes("New feature"))).toBe(true);
  });
});

describe("dispatch on poll (#280)", () => {
  it("wakes an idle agent holding a todo task without a GitHub change", async () => {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      admission: { stages: ["QA", "Developer"], stageGate: "priority", maxOpenPerAgent: 1, dispatchOnPoll: true },
    });
    env.fake.projectOptions = OPTIONS;
    await ready(env, 1, "New feature");
    await env.sync();
    env.wake.mockClear();
    await env.sync();
    const reasons = env.wake.mock.calls.map((c) => (c[2] as { reason: string }).reason);
    expect(reasons.some((r) => r.startsWith("github_dispatch_poll:"))).toBe(true);
  });

  it("dispatch tries the next todo task when the host does not queue the oldest", async () => {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      wakeDebounceSeconds: 0,
      admission: { stages: ["QA", "Developer"], stageGate: "priority", maxOpenPerAgent: 5, dispatchOnPoll: true },
    });
    env.fake.projectOptions = OPTIONS;
    // Earlier dispatch wakes that the host did not queue leave no fingerprint (#275).
    env.wake.mockImplementation((async () => ({ queued: false, runId: null })) as never);
    await ready(env, 1, "Held by reconciliation");
    await env.sync();
    await ready(env, 2, "Next in queue");
    await env.sync();
    const issues = await env.issues();
    const first = issues.find((i) => i.title.includes("Held by reconciliation"))!;
    const second = issues.find((i) => i.title.includes("Next in queue"))!;
    env.wake.mockClear();
    // The host answers runId null for a task held by execution
    // reconciliation; that must not poison the whole agent queue.
    env.wake.mockImplementation((async (issueId: string) =>
      issueId === first.id ? { queued: false, runId: null } : { queued: true, runId: "run-2" }) as never);
    await env.sync();
    const dispatched = env.wake.mock.calls
      .filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:"))
      .map((c) => c[0]);
    expect(dispatched).toEqual([first.id, second.id]);
  });
});

describe("dispatch respects maxWorking (#203)", () => {
  it("does not create a new Working entry above the cap, but drains Working", async () => {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      wakeDebounceSeconds: 0,
      admission: { stages: ["QA", "Developer"], stageGate: "priority", maxOpenPerAgent: 5, maxWorking: 1, dispatchOnPoll: true },
    });
    env.fake.projectOptions = OPTIONS;
    await ready(env, 1, "Waiting for QA", ["paperclip", "agent:qa"]);
    await env.sync();
    const qa = (await env.issues()).find((i) => i.title.includes("Waiting for QA"))!;
    // Parked on a future monitor: does not occupy the cap, Developer admits.
    await env.updateIssue(qa.id, { monitorNextCheckAt: new Date(Date.now() + 86_400_000) });
    await ready(env, 2, "New feature");
    await env.sync();
    const dev = (await env.issues()).find((i) => i.title.includes("New feature"))!;
    expect(dev).toBeTruthy();
    // Monitor due again: two live tasks, cap is 1. QA is ahead in the
    // dispatch order and keeps the slot; dispatch must not hand-on the Ready
    // Developer task into Working above the cap.
    await env.updateIssue(qa.id, { monitorNextCheckAt: new Date(Date.now() - 1000) });
    env.wake.mockClear();
    env.fake.addComment(2, "alice", "please look again");
    await env.sync();
    const held = env.wake.mock.calls
      .filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:"))
      .map((c) => c[0]);
    expect(held).not.toContain(dev.id);
    // Already in Working, the same task may wake so the column drains.
    env.fake.setColumn(2, "Working");
    env.fake.addComment(2, "alice", "still waiting");
    env.wake.mockClear();
    await env.sync();
    const drained = env.wake.mock.calls
      .filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:"))
      .map((c) => c[0]);
    expect(drained).toContain(dev.id);
  });
});

describe("dispatch skips unchanged tasks (#275)", () => {
  const dispatchCalls = (env: Awaited<ReturnType<typeof createEnv>>) =>
    env.wake.mock.calls.filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:"));

  async function queued(extra: Record<string, unknown> = {}) {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      wakeDebounceSeconds: 0,
      admission: { stages: ["QA", "Developer"], stageGate: "priority", maxOpenPerAgent: 5, dispatchOnPoll: true },
      ...extra,
    });
    env.fake.projectOptions = OPTIONS;
    await ready(env, 1, "New feature");
    await env.sync();
    return env;
  }

  it("does not wake twice for the same GitHub state", async () => {
    const env = await queued();
    env.wake.mockClear();
    await env.sync(); // first dispatch wake (or already done in the first sync)
    env.wake.mockClear();
    await env.sync();
    await env.sync();
    expect(dispatchCalls(env)).toHaveLength(0);
  });

  it("wakes again after a new GitHub comment", async () => {
    const env = await queued();
    await env.sync();
    env.wake.mockClear();
    env.fake.addComment(1, "alice", "please look again");
    await env.sync();
    expect(env.wake.mock.calls.length).toBeGreaterThan(0);
  });

  it("wakes again after a label change", async () => {
    const env = await queued();
    await env.sync();
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["paperclip", "extra"] } as never);
    await env.sync();
    expect(env.wake.mock.calls.length).toBeGreaterThan(0);
  });
});

describe("dispatch pipeline mode (#275)", () => {
  async function two(stageGate: "pipeline" | "priority") {
    const env = await createEnv({
      runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
      wakeDebounceSeconds: 0,
      admission: { stages: ["QA", "Developer"], stageGate, maxOpenPerAgent: 5, dispatchOnPoll: true },
    });
    env.fake.projectOptions = OPTIONS;
    env.wake.mockImplementation((async () => ({ queued: false, runId: null })) as never);
    await ready(env, 1, "Waiting for QA", ["paperclip", "agent:qa"]);
    await ready(env, 2, "New feature");
    await env.sync();
    await env.sync();
    env.wake.mockImplementation((async () => ({ queued: true, runId: "run-x" })) as never);
    env.wake.mockClear();
    await env.sync();
    return env;
  }
  const woken = (env: Awaited<ReturnType<typeof two>>) =>
    env.wake.mock.calls.filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:")).map((c) => c[0]);

  it("wakes only the earliest stage with live work", async () => {
    const env = await two("pipeline");
    const qa = (await env.issues()).find((i) => i.title.includes("Waiting for QA"))!;
    expect(woken(env)).toEqual([qa.id]);
  });

  it("priority mode still wakes every idle agent", async () => {
    const env = await two("priority");
    expect(woken(env)).toHaveLength(2);
  });
});

const WRITEBACK = {
  postBacklink: false,
  projectStatus: true,
  transitions: [
    { paperclipStatus: "in_progress", column: "Working", fromColumns: ["Ready", "Deploy HLG", "Deploy"], excludeAgents: ["QA"] },
    { paperclipStatus: "in_review", column: "In Review", fromColumns: ["Ready", "Working", "Deploy HLG"], onlyAgents: ["QA"], requireLabels: ["agent:qa:accepted", "agent:security:accepted"] },
  ],
};

async function board(labels: string[], column: string) {
  const env = await createEnv({
    syncMode: "bidirectional", labels: [], runMode: "symphony_compatible",
    openStatuses: [...COLUMNS, "Backlog"], project: { number: 7, columns: COLUMNS }, routing,
    writeBack: WRITEBACK,
  });
  env.fake.projectOptions = OPTIONS;
  env.fake.addIssue({ number: 1, title: "Task", labels });
  env.fake.setColumn(1, column);
  await env.sync();
  const issue = (await env.issues())[0]!;
  return { env, issue, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("hand-on / hand-off guards (#280)", () => {
  it("hand-on sees a checkout that happens during the importing poll", async () => {
    const env = await createEnv({
      syncMode: "bidirectional", labels: [], runMode: "symphony_compatible",
      openStatuses: [...COLUMNS, "Backlog"], project: { number: 7, columns: COLUMNS }, routing,
      writeBack: WRITEBACK,
    });
    env.fake.projectOptions = OPTIONS;
    env.fake.addIssue({ number: 1, title: "Task", labels: [] });
    env.fake.setColumn(1, "Ready");
    // The harness checks the task out as soon as the import wakes the
    // agent, while the poll still holds its cached todo copy. The poll's
    // catch-up projection must read the fresh status and move Working.
    env.wake.mockImplementation((async (issueId: string) => {
      await env.harness.ctx.issues.update(issueId, { status: "in_progress" } as never, "co-1");
      return { queued: true, runId: "run-1" };
    }) as never);
    await env.sync();
    const item = `item-${env.fake.byNumber(REPO, 1).node_id}`;
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
  });

  it("hand-on still projects a checkout on a linked issue GitHub did not change (#225)", async () => {
    const { env, issue, item } = await board([], "Ready");
    // The scheduled poll skips the unchanged issue's full pass, but the
    // silent checkout (no issue.updated event) must still reach Working.
    await env.harness.ctx.issues.update(issue.id, { status: "in_progress" } as never, "co-1");
    await env.sync();
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
  });

  it("worker hand-on moves Deploy HLG back to Working", async () => {
    const { env, issue, item } = await board([], "Deploy HLG");
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
  });

  it("the excluded agent (DevOps) never moves Working", async () => {
    const { env, issue } = await board(["agent:qa"], "Ready");
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.columnMoves).toEqual([]);
  });

  it("hand-on never pulls Backlog or In Review", async () => {
    for (const column of ["Backlog", "In Review"]) {
      const { env, issue } = await board([], "Ready");
      // A person moves it to a human column after import; the next poll
      // records that column and the hand-on must leave it there.
      env.fake.setColumn(1, column);
      await env.sync();
      await env.updateIssue(issue.id, { status: "in_progress" });
      expect(env.fake.columnMoves).toEqual([]);
    }
  });

  it("hand-off moves In Review only with both gates on the issue", async () => {
    const gated = await board(["agent:qa", "agent:qa:accepted", "agent:security:accepted"], "Working");
    await gated.env.updateIssue(gated.issue.id, { status: "in_review" });
    expect(gated.env.fake.columnMoves).toEqual([{ itemId: gated.item, optionId: "opt-In Review" }]);

    const ungated = await board(["agent:qa", "agent:qa:accepted"], "Working");
    await ungated.env.updateIssue(ungated.issue.id, { status: "in_review" });
    expect(ungated.env.fake.columnMoves).toEqual([]);
  });

  it("a worker hand-off does not move In Review", async () => {
    const { env, issue } = await board(["agent:qa:accepted", "agent:security:accepted"], "Working");
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.columnMoves).toEqual([]);
  });
});
