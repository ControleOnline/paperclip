import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// agents-brain-community#668 (CON-1505, CON-1246): a person of the
// organization answered the blocked task's question on GitHub. The plugin
// posted "Há comentário novo", but the wake only reaches todo/in_progress, so
// the task stayed blocked and nobody was woken. The answer is the trigger: the
// task returns to todo and the owner is woken, once per comment.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy", "Backlog", "Blocked", "Done"];

async function blockedOnCard() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: [] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-dev");
  // The agent blocks on an external wait; the card follows to Blocked (#591).
  await env.updateIssue(issue.id, { status: "blocked", executionRunId: null, checkoutRunId: null });
  env.fake.setColumn(1, "Blocked");
  await env.sync();
  env.wake.mockClear();
  return { env, issue };
}

describe("a person's answer on GitHub unblocks the blocked task (agents-brain-community#668)", () => {
  it("returns the task to todo for its owner and wakes it once", async () => {
    const { env, issue } = await blockedOnCard();
    env.fake.addComment(1, "kim", "the key stays on user kim", REPO, "OWNER");
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(env.wake.mock.calls.filter((c) => c[0] === issue.id)).toHaveLength(1);
    const bodies = (await env.comments(issue.id)).map((c) => c.body);
    expect(bodies.some((b) => b.includes(`A person answered on GitHub ${REPO}#1 while this task was blocked`))).toBe(true);
  });

  it("acts once per comment: a task blocked again stays blocked until a new answer", async () => {
    const { env, issue } = await blockedOnCard();
    env.fake.addComment(1, "kim", "answer", REPO, "MEMBER");
    await env.sync();
    await env.updateIssue(issue.id, { status: "blocked", executionRunId: null, checkoutRunId: null });
    env.fake.touch(1, { title: "Task (renamed)" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("blocked");
    env.fake.addComment(1, "kim", "second answer", REPO, "COLLABORATOR");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
  });

  it("ignores a comment from outside the organization", async () => {
    const { env } = await blockedOnCard();
    env.fake.addComment(1, "stranger", "please unblock", REPO, "NONE");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("blocked");
  });

  it("ignores bots and the connector itself", async () => {
    const { env } = await blockedOnCard();
    env.fake.addComment(1, "ci-helper[bot]", "build passed", REPO, "MEMBER");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("blocked");
  });

  it("leaves a blocked task with a live run alone", async () => {
    const { env, issue } = await blockedOnCard();
    await env.updateIssue(issue.id, { executionRunId: "run-live" });
    env.fake.addComment(1, "kim", "answer", REPO, "OWNER");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("blocked");
  });
});

describe("a follow-up cancels the task it replaces (agents-brain-community#668)", () => {
  async function reopened(status: "in_review" | "done") {
    const env = await createEnv({ reopenPolicy: "follow_up" });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status });
    await env.sync();
    env.fake.addComment(1, "requester", "not what I asked for");
    await env.sync();
    const all = await env.issues();
    return { previous: all.find((i) => i.id === issue.id)!, followUp: all.find((i) => i.id !== issue.id)! };
  }

  it("an in_review task replaced by its follow-up is cancelled", async () => {
    const { previous, followUp } = await reopened("in_review");
    expect(followUp.status).toBe("todo");
    expect(previous.status).toBe("cancelled");
  });

  it("a done task stays done", async () => {
    const { previous } = await reopened("done");
    expect(previous.status).toBe("done");
  });
});

// QA rejection on agents-brain-community#668: the server only resolves a
// dependent once its blocker is done; a cancelled blocker keeps blocking
// (server/src/services/issues.ts, getDependencyReadiness). CON-1243 was
// cancelled and CON-1246 still got 409 until the relation was removed by hand.
describe("a superseded task never blocks its follow-up (agents-brain-community#668)", () => {
  async function blockedFollowUp(withUnrelatedBlocker: boolean) {
    const env = await createEnv({ reopenPolicy: "follow_up" });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"] });
    await env.sync();
    const first = (await env.issues())[0]!;
    await env.updateIssue(first.id, { status: "in_review" });
    await env.sync();
    env.fake.addComment(1, "requester", "not what I asked for");
    await env.sync();
    const all = await env.issues();
    const previous = all.find((i) => i.id === first.id)!;
    const followUp = all.find((i) => i.id !== first.id)!;
    expect(previous.status).toBe("cancelled");
    const blockers = [previous.id];
    let unrelatedId: string | null = null;
    if (withUnrelatedBlocker) {
      const unrelated = await env.harness.ctx.issues.create({ companyId: COMPANY, title: "Other work", status: "todo" });
      await env.harness.ctx.issues.update(unrelated.id, { status: "cancelled" }, COMPANY);
      unrelatedId = unrelated.id;
      blockers.push(unrelated.id);
    }
    // CON-1246: the relation was recorded after the follow-up existed.
    await env.harness.ctx.issues.relations.addBlockers(followUp.id, blockers, COMPANY);
    await env.updateIssue(followUp.id, { status: "blocked", executionRunId: null, checkoutRunId: null });
    await env.sync();
    env.wake.mockClear();
    return { env, previous, followUp, unrelatedId };
  }

  it("a person's answer removes the cancelled predecessor as blocker; the follow-up returns to todo and is woken", async () => {
    const { env, previous, followUp } = await blockedFollowUp(false);
    env.fake.addComment(1, "kim", "go ahead", REPO, "OWNER");
    await env.sync();
    const relations = await env.harness.ctx.issues.relations.get(followUp.id, COMPANY);
    expect(relations.blockedBy.map((b) => b.id)).not.toContain(previous.id);
    const after = (await env.issues()).find((i) => i.id === followUp.id)!;
    expect(after.status).toBe("todo");
    const wakes = env.wake.mock.calls.map((c, i) => ({ id: c[0], result: env.wake.mock.results[i]! }));
    const followUpWakes = wakes.filter((w) => w.id === followUp.id);
    expect(followUpWakes).toHaveLength(1);
    // The harness refuses a wake while an unresolved blocker remains.
    await expect(followUpWakes[0]!.result.value).resolves.toMatchObject({ queued: true });
    const bodies = (await env.comments(followUp.id)).map((c) => c.body);
    expect(bodies.some((b) => b.startsWith("Removed ") && b.includes("this follow-up replaces it"))).toBe(true);
  });

  it("keeps a blocker that is not a predecessor of the follow-up", async () => {
    const { env, previous, followUp, unrelatedId } = await blockedFollowUp(true);
    env.fake.addComment(1, "kim", "go ahead", REPO, "OWNER");
    await env.sync();
    const ids = (await env.harness.ctx.issues.relations.get(followUp.id, COMPANY)).blockedBy.map((b) => b.id);
    expect(ids).not.toContain(previous.id);
    expect(ids).toContain(unrelatedId);
  });
});

