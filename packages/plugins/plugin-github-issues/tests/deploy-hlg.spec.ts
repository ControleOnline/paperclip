import { describe, expect, it } from "vitest";
import { baseConfig, createEnv } from "./env.js";

// #165 (agents-mcp#374): "Deploy HLG" is a column trigger for DevOps
// (staging), like "Deploy" for production. agent-qa stands in for DevOps.
const BOARD = {
  labels: [],
  runMode: "symphony_compatible",
  project: { number: 7, columns: ["Ready", "Working", "Deploy HLG"] },
  openStatuses: ["Ready"],
  reopenStatuses: ["Deploy", "Deploy HLG"],
  routing: {
    triageAgentId: "agent-triage",
    deliveryAgent: "Developer",
    agentLabelPrefix: "agent:",
    labelsWake: true,
    rules: [{ kind: "project_column", match: "Deploy HLG", agentId: "agent-qa" }],
  },
};

function wakesOf(env: Awaited<ReturnType<typeof createEnv>>, issueId: string) {
  return env.wake.mock.calls.filter((call) => call[0] === issueId);
}

describe("Deploy HLG column trigger (#165)", () => {
  it("hands a finished task to the column agent ahead of a stale stage label, once", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-dev");
    await env.updateIssue(issue.id, { status: "done" });

    env.wake.mockClear();
    env.fake.setColumn(1, "Deploy HLG");
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after).toMatchObject({ status: "todo", assigneeAgentId: "agent-qa" });
    expect(wakesOf(env, issue.id)).toHaveLength(1);

    env.wake.mockClear();
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("imports an unlinked issue already in Deploy HLG as todo for the column agent", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["agent:security"] });
    env.fake.setColumn(1, "Deploy HLG");
    await env.sync();
    const [issue] = await env.issues();
    expect(issue).toMatchObject({ status: "todo", assigneeAgentId: "agent-qa" });
    expect(wakesOf(env, issue!.id)).toHaveLength(1);
  });

  it("activates a waiting task and fires for a task already sitting in the column when the rule is added", async () => {
    const noRule = { ...BOARD, routing: { ...BOARD.routing, rules: [] } };
    const env = await createEnv(noRule);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "backlog" });
    env.fake.setColumn(1, "Deploy HLG");
    await env.sync();
    expect((await env.issues())[0]).toMatchObject({ status: "backlog", assigneeAgentId: "agent-dev" });

    env.wake.mockClear();
    env.harness.setConfig(baseConfig(BOARD));
    await env.sync();
    expect((await env.issues())[0]).toMatchObject({ status: "todo", assigneeAgentId: "agent-qa" });
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("activates a waiting task already routed by the column, once", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["agent:qa"] });
    env.fake.setColumn(1, "Deploy HLG");
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue).toMatchObject({ status: "todo", assigneeAgentId: "agent-qa" });
    await env.updateIssue(issue.id, { status: "backlog" });
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["agent:qa", "agent:qa:accepted"] });
    await env.sync();
    expect((await env.issues())[0]).toMatchObject({ status: "todo", assigneeAgentId: "agent-qa" });
    expect(wakesOf(env, issue.id)).toHaveLength(1);
    env.wake.mockClear();
    await env.sync();
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("does not re-fire while a woken task stays in the column", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["agent:qa"] });
    env.fake.setColumn(1, "Deploy HLG");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_review" });
    env.wake.mockClear();
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("reopens a finished round as one follow-up for the column agent under follow_up policy", async () => {
    const env = await createEnv({ ...BOARD, reopenPolicy: "follow_up" });
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_review" });

    env.fake.setColumn(1, "Deploy HLG");
    await env.sync();
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(2);
    expect(issues.find((i) => i.id === issue.id)!.status).toBe("in_review");
    const followUp = issues.find((i) => i.id !== issue.id)!;
    expect(followUp).toMatchObject({ status: "todo", assigneeAgentId: "agent-qa" });
    expect(wakesOf(env, followUp.id)).toHaveLength(1);
  });
});
