import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { STATUSES } from "./fake-jira.js";

// #131: labels route and wake agents like statuses (opt-in on Jira).
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Manager",
  labelsWake: true,
  rules: [
    { kind: "label", match: "dev", agentId: "agent-dev" },
    { kind: "label", match: "qa", agentId: "agent-qa" },
  ],
};
const symphony = { runMode: "symphony_compatible", routing };
const status = (s: { id: string; name: string; categoryKey: string }) => ({ id: s.id, name: s.name, statusCategory: { key: s.categoryKey } });

function wakesOf(env: Awaited<ReturnType<typeof createEnv>>, issueId: string) {
  return env.wake.mock.calls.filter((call) => call[0] === issueId);
}

describe("Jira label routing wakes agents (#131)", () => {
  it("imports, activates and wakes a task a label routes, outside the open statuses", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ id: "1", key: "TMS-1", summary: "Task", status: STATUSES.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(issue.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands the task to the new label's agent when the label is switched, reopening a finished round", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ id: "1", key: "TMS-1", summary: "Task", status: STATUSES.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.wake.mockClear();
    env.fake.touch("1", { labels: ["qa"] });
    await env.sync();
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands the task to the remaining route when the label is removed", async () => {
    const env = await createEnv(symphony);
    env.fake.addIssue({ id: "1", key: "TMS-1", summary: "Task", status: STATUSES.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.wake.mockClear();
    env.fake.touch("1", { labels: [] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-triage");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("wakes once when a label and the status change in the same event", async () => {
    const env = await createEnv({ ...symphony, wakeDebounceSeconds: 0 });
    env.fake.addIssue({ id: "1", key: "TMS-1", summary: "Task", status: STATUSES.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.wake.mockClear();
    env.fake.touch("1", { labels: ["qa"], status: status(STATUSES.selected) });
    await env.sync();
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("leaves label changes alone when labels do not wake agents (default)", async () => {
    const env = await createEnv({ runMode: "symphony_compatible", routing: { ...routing, labelsWake: undefined } });
    env.fake.addIssue({ id: "1", key: "TMS-1", summary: "Task", status: STATUSES.backlog, labels: ["dev"] });
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
    expect(env.wake).not.toHaveBeenCalled();
  });
});
