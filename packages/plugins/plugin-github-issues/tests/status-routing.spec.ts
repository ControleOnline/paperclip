import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

const rules = [
  { kind: "label", match: "paperclip", agentId: "agent-qa" },
  { kind: "state", match: "reopened", agentId: "agent-dev" },
];

describe("issue link and status routing (#69)", () => {
  it("fills the issue external link with the GitHub issue on import", async () => {
    const env = await createEnv();
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug"] });
    await env.sync();
    expect((await env.issues())[0]!.externalUrl).toBe(`https://github.com/${REPO}/issues/1`);
  });

  it("backfills the link of an issue imported before the field existed", async () => {
    const env = await createEnv();
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.update(issue.id, { externalUrl: null }, COMPANY);
    env.fake.touch(1, { title: "Task (edited)" });
    await env.sync();
    expect((await env.issues())[0]!.externalUrl).toBe(`https://github.com/${REPO}/issues/1`);
  });

  it("hands a reopened issue to the agent of a state rule, ahead of the other rules", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", rules } });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-qa");
    await env.updateIssue(issue.id, { status: "done" });
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    env.fake.touch(1, { state: "open", state_reason: "reopened" });
    await env.sync();
    const reopened = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(reopened.assigneeAgentId).toBe("agent-dev");
    expect(reopened.status).toBe("todo");
  });

  it("does not re-route existing links when no state rule is configured", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", rules: [rules[0]] } });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.update(issue.id, { assigneeAgentId: "agent-dev" }, COMPANY);
    env.fake.touch(1, { state: "open", state_reason: "reopened" });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");
  });
});
