import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO, SERVICE_LOGIN } from "./fake-github.js";

// agents-brain-community#630: the empty-wake loop. The dispatch poll re-woke
// the same agent whenever GitHub "changed", but the change was the plugin's
// own doing: its Ready<->Working hand-on when a run started/ended and its own
// notes on the issue. Only a person's signal (labels, assignees, a human
// comment, a column other than Ready/Working) may wake again, and write-back
// never bounces a card Working -> Ready or out of In Review.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [{ kind: "label", match: "agent:qa", agentId: "agent-qa" }],
};
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy"];
const OPTIONS = [...COLUMNS, "Backlog", "Blocked", "Done"].map((name) => ({ id: `opt-${name}`, name }));

type Env = Awaited<ReturnType<typeof createEnv>>;
const dispatchCalls = (env: Env) =>
  env.wake.mock.calls.filter((c) => (c[2] as { reason: string }).reason.startsWith("github_dispatch_poll:"));

async function queued() {
  const env = await createEnv({
    runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready", "Working"], routing,
    wakeDebounceSeconds: 0,
    admission: { stages: ["QA", "Developer"], stageGate: "priority", maxOpenPerAgent: 5, dispatchOnPoll: true },
  });
  env.fake.projectOptions = OPTIONS;
  env.fake.addIssue({ number: 1, title: "New feature", labels: ["paperclip"] });
  env.fake.setColumn(1, "Ready");
  await env.sync();
  await env.sync();
  env.wake.mockClear();
  return env;
}

describe("dispatch ignores the plugin's own changes (abc#630)", () => {
  it("a Ready<->Working bounce does not re-wake the agent", async () => {
    const env = await queued();
    env.fake.setColumn(1, "Working");
    env.fake.touch(1, {});
    await env.sync();
    env.fake.setColumn(1, "Ready");
    env.fake.touch(1, {});
    await env.sync();
    expect(dispatchCalls(env)).toHaveLength(0);
  });

  it("the plugin's own comment does not re-wake the agent", async () => {
    const env = await queued();
    env.fake.addComment(1, SERVICE_LOGIN, "Developer via Paperclip: started work on this issue.");
    await env.sync();
    await env.sync();
    expect(dispatchCalls(env)).toHaveLength(0);
  });

  it("a human comment still wakes", async () => {
    const env = await queued();
    env.fake.addComment(1, "alice", "please look again");
    await env.sync();
    expect(env.wake.mock.calls.length).toBeGreaterThan(0);
  });

  it("a label change still wakes", async () => {
    const env = await queued();
    env.fake.touch(1, { labels: ["paperclip", "extra"] } as never);
    await env.sync();
    expect(env.wake.mock.calls.length).toBeGreaterThan(0);
  });
});

const WRITEBACK = {
  postBacklink: false,
  projectStatus: true,
  transitions: [
    { paperclipStatus: "in_progress", column: "Working", fromColumns: ["Ready", "In Review", "Deploy HLG", "Deploy"] },
    // A misconfigured "run ended" projection, like the one removed in #337.
    { paperclipStatus: "todo", column: "Ready", fromColumns: ["Working", "In Review"] },
  ],
};

async function board(column: string) {
  const env = await createEnv({
    syncMode: "bidirectional", labels: [], runMode: "symphony_compatible",
    openStatuses: [...COLUMNS, "Backlog"], project: { number: 7, columns: COLUMNS }, routing,
    writeBack: WRITEBACK,
  });
  env.fake.projectOptions = OPTIONS;
  env.fake.addIssue({ number: 1, title: "Task", labels: [] });
  env.fake.setColumn(1, column);
  await env.sync();
  const issue = (await env.issues())[0]!;
  return { env, issue, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("write-back never moves a card backwards (abc#630)", () => {
  it("a run ending does not move Working back to Ready", async () => {
    const { env, issue } = await board("Working");
    await env.updateIssue(issue.id, { status: "in_progress" });
    await env.updateIssue(issue.id, { status: "todo" });
    expect(env.fake.columnMoves).toEqual([]);
  });

  it("In Review is never moved back to Ready or Working", async () => {
    const { env, issue } = await board("In Review");
    await env.updateIssue(issue.id, { status: "in_progress" });
    await env.updateIssue(issue.id, { status: "todo" });
    expect(env.fake.columnMoves).toEqual([]);
  });

  it("Ready still moves to Working on hand-on", async () => {
    const { env, issue, item } = await board("Ready");
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
  });
});
