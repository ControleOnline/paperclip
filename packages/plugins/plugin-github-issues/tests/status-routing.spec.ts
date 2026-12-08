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

describe("external link backfill (#69)", () => {
  it("links issues imported before the field, closed ones and link-less ones included, once", async () => {
    const env = await createEnv();
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug"] });
    env.fake.addIssue({ number: 2, title: "Other", labels: ["paperclip", "bug"] });
    await env.sync();
    const imported = await env.issues();
    const orphan = await env.harness.ctx.issues.create({
      companyId: COMPANY, title: `[${REPO}#9] Old`, status: "done",
      originKind: imported[0]!.originKind as never, originId: "github:github.com:999",
    });
    for (const issue of imported) await env.harness.ctx.issues.update(issue.id, { status: "done", externalUrl: null }, COMPANY);
    await env.harness.ctx.state.delete({ scopeKind: "company", scopeId: COMPANY, namespace: "github-issues", stateKey: "external-url-backfill:v1:github.com" });
    await env.sync();
    const after = await env.issues();
    expect(after.filter((i) => i.id !== orphan.id).map((i) => i.externalUrl).sort()).toEqual([
      `https://github.com/${REPO}/issues/1`, `https://github.com/${REPO}/issues/2`,
    ]);
    expect(after.find((i) => i.id === orphan.id)!.externalUrl).toBe(`https://github.com/${REPO}/issues/9`);
  });
});
