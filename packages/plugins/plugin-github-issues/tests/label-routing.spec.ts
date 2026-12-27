import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// #131: labels route and wake agents like columns.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Manager",
  rules: [
    { kind: "label", match: "dev", agentId: "agent-dev" },
    { kind: "label", match: "qa", agentId: "agent-qa" },
  ],
};
// "ready" is a column no test issue sits in: open issues stay idle unless a label routes them.
const symphony = { runMode: "symphony_compatible", openStatuses: ["ready"], routing };

function wakesOf(env: Awaited<ReturnType<typeof createEnv>>, issueId: string) {
  return env.wake.mock.calls.filter((call) => call[0] === issueId);
}

describe("label routing wakes agents (#131)", () => {
  it("activates and wakes the label's agent on import", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(issue.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("assigns and wakes the label's agent when a label is added", async () => {
    // Open issues open a task here, so the issue exists before the label.
    const env = await createEnv({ runMode: "symphony_compatible", routing });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-triage");
    env.wake.mockClear();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { labels: ["paperclip", "dev"] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands the task to the new label's agent when the label is switched, reopening a finished round", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands the task to the remaining route when the label is removed", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["paperclip"] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-triage");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  // paperclip#348 (CON-1558): Design/UX finished (done) and removed its label
  // with the card still in Working. Waking a done task queues nothing, so the
  // card held a Working slot forever. An open column returns it to todo.
  it("returns a finished task to todo for the default route when the last label goes and the card is in an open column", async () => {
    const env = await createEnv({ ...symphony, openStatuses: ["open"] });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["paperclip"] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-triage");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
    const notes = (await env.comments(issue.id)).map((c) => c.body).join("\n");
    expect(notes).toContain("no stage label left");
    expect(notes).not.toContain("rejeitada");
  });

  it("leaves a finished task done when the last label goes and the card is not in an open column", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.fake.touch(1, { labels: ["paperclip"] });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
  });

  it("wakes once when a label and the issue state change in the same event", async () => {
    const env = await createEnv({ ...symphony, wakeDebounceSeconds: 0, openStatuses: ["open"] });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"], state: "closed" });
    env.fake.addIssue({ number: 2, title: "Other", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues()).find((i) => i.title.includes("Other"))!;
    env.wake.mockClear();
    env.fake.touch(2, { labels: ["paperclip", "dev"], title: "Other (edited)" });
    await env.sync();
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("keeps an issue in progress with its agent while a run is active, and hands off when the run ends (#510)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("automatically when the current run ends"))).toBe(true);

    // The run ends; nothing changes on GitHub. The pending hand-off still applies.
    env.wake.mockClear();
    await env.updateIssue(issue.id, { executionRunId: null });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands an in-progress issue with no active run to the label's agent at once (#510)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
    expect((await env.comments(issue.id)).some((c) => c.body.includes("should hand off"))).toBe(false);
  });

  it("never takes an in-progress issue from a person (#510)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", assigneeAgentId: null, assigneeUserId: "user-1" });
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeUserId).toBe("user-1");
    expect(after.assigneeAgentId).toBeNull();
    expect(after.status).toBe("in_progress");
  });

  it("does not walk back a Paperclip-side reassignment once the hand-off was applied (#92, #510)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "qa"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", assigneeAgentId: "agent-dev" });
    await env.sync();
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("in_progress");
  });

  it("hands off a held label route when the run ends with the task back in todo (paperclip#203, #285)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");

    // The run ends and the old owner leaves the task in todo before the next
    // sync; nothing changes on GitHub, so the fingerprint is already consumed.
    env.wake.mockClear();
    await env.updateIssue(issue.id, { status: "todo", executionRunId: null });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  // CON-1500 (owner, 2026-12-25): the held label decision still wins over a
  // Paperclip-side reassignment made meanwhile (QA verdict -> Security).
  it("hands a todo task reassigned in Paperclip to the held label route (paperclip#203, CON-1500)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    await env.updateIssue(issue.id, { status: "todo", executionRunId: null, assigneeAgentId: "agent-triage" });
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });

  it("never takes a todo task from a person while a label hand-off was held (paperclip#203)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    await env.updateIssue(issue.id, { status: "todo", executionRunId: null, assigneeAgentId: null, assigneeUserId: "user-1" });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeUserId).toBe("user-1");
    expect(after.assigneeAgentId).toBeNull();
  });

  it("keeps a todo task assigned by a comment command against the label route (#92, paperclip#203)", async () => {
    const env = await createEnv({ ...symphony, syncMode: "bidirectional" });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    env.fake.addComment(1, "luiz", "/paperclip assign @qa");
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });

  it("keeps the old behavior when labels do not wake agents", async () => {
    const env = await createEnv({ ...symphony, routing: { ...routing, labelsWake: false } });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
    expect(env.wake).not.toHaveBeenCalled();
  });
});
