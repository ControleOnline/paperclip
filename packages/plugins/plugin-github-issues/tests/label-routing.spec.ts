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

  it("does not take an issue from an agent whose run is alive, and hands off once it ends", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-live" } as never);
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");
    await env.updateIssue(issue.id, { executionRunId: null } as never);
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });

  it("hands off an in-progress issue nobody is running (board stall 2026-12-24)", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });
    env.fake.touch(1, { labels: ["paperclip", "qa"] });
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
