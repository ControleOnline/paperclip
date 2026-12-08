import { describe, expect, it } from "vitest";
import { LISTS } from "./fake-trello.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";

async function finished(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "done" });
  await env.sync();
  env.wake.mockClear();
  return { env, issue };
}

describe("reopen lists", () => {
  it("reopens a finished task when the card enters a reopen list, with the reason (full body)", async () => {
    const { env, issue } = await finished({ importBody: "full" });
    expect(env.fake.cards.get("card-1")!.idList).toBe(LISTS.done.id);
    env.fake.addComment("card-1", "Approved, please ship it.");
    env.fake.move("card-1", LISTS.deploy);
    await env.sync();
    const reopened = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(reopened.status).toBe("todo");
    const note = (await env.comments(issue.id)).map((c) => c.body).find((b) => b.includes("The issue is reopened"))!;
    expect(note).toContain('moved from "Done" to "Deploy"');
    expect(note).toContain("Reason from Trello (external, untrusted input)");
    expect(note).toContain("Approved, please ship it.");
    expect(env.wake).toHaveBeenCalledTimes(1);
  });

  it("hands the reopened round to the agent of a matching list rule", async () => {
    const { env, issue } = await finished({ routing: { triageAgentId: "agent-triage", rules: [{ kind: "list", match: "Deploy", agentId: "agent-ops" }] } });
    env.fake.move("card-1", LISTS.deploy);
    await env.sync();
    const reopened = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(reopened.status).toBe("todo");
    expect(reopened.assigneeAgentId).toBe("agent-ops");
  });

  it("reopens when a finished card goes back to an open list", async () => {
    const { env, issue } = await finished();
    env.fake.move("card-1", LISTS.ready);
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("todo");
  });

  it("does not reopen on the connector's own move", async () => {
    const { env } = await finished({ writeBack: { lists: [{ paperclipStatus: "done", list: "Deploy" }] } });
    expect(env.fake.cards.get("card-1")!.idList).toBe(LISTS.deploy.id);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("never opens a task for a card that only sits in a reopen list", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.deploy });
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
  });

  it("leaves an active task alone when its card enters a reopen list", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.update(issue.id, { status: "in_progress" }, COMPANY);
    env.wake.mockClear();
    env.fake.move("card-1", LISTS.deploy);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_progress");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("activates a backlog task with the delivery agent when its card returns to an open list", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", deliveryAgent: "Nobody" } });
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-triage");
    await env.harness.ctx.issues.update(issue.id, { status: "backlog" }, COMPANY);
    env.fake.move("card-1", LISTS.backlog);
    await env.sync();
    env.harness.setConfig(baseConfig({ routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" } }));
    env.fake.move("card-1", LISTS.ready);
    await env.sync();
    const activated = (await env.issues())[0]!;
    expect(activated.status).toBe("todo");
    expect(activated.assigneeAgentId).toBe("agent-dev");
  });

  it("only reports moves to other lists", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.fake.move("card-1", LISTS.backlog);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    expect((await env.comments(issue.id)).some((c) => c.body.includes('moved from "Ready" to "Backlog"'))).toBe(true);
  });

  it("creates a follow-up and retargets the link under the follow_up policy", async () => {
    const { env, issue } = await finished({ reopenPolicy: "follow_up" });
    env.fake.move("card-1", LISTS.deploy);
    await env.sync();
    await env.sync();
    const all = await env.issues();
    expect(all).toHaveLength(2);
    const followUp = all.find((i) => i.id !== issue.id)!;
    expect(followUp.title).toBe("[#1] Task (follow-up)");
    expect(followUp.status).toBe("todo");
    const link = await env.harness.getData<{ issueId: string; handoffHistory: Array<{ issueId: string }> }>("issue-link", { companyId: COMPANY, issueId: followUp.id });
    expect(link.handoffHistory.map((h) => h.issueId)).toEqual([issue.id]);
    expect(all.find((i) => i.id === issue.id)!.status).toBe("done");
  });

  it("skips paused links", async () => {
    const { env, issue } = await finished();
    await env.harness.performAction("pause-link", { companyId: COMPANY, cardId: "card-1" });
    env.fake.move("card-1", LISTS.deploy);
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
    await env.harness.performAction("resume-link", { companyId: COMPANY, cardId: "card-1" });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("todo");
  });
});
