import { describe, expect, it } from "vitest";
import { STATUSES, doc, para } from "./fake-jira.js";
import { COMPANY, createEnv } from "./env.js";

const tester = { accountId: "acc-qa", displayName: "Ana QA" };

async function handedOff(overrides: Record<string, unknown> = {}) {
  const env = await createEnv({ syncMode: "bidirectional", importBody: "full", ...overrides });
  env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("scope")) });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "in_review" });
  await env.sync();
  env.wake.mockClear();
  return { env, issue };
}

describe("external state transitions (full body)", () => {
  it("reopens an in_review issue when Jira moves back to Review, with the rejection reason", async () => {
    const { env, issue } = await handedOff();
    expect(env.fake.issues.get("10001")!.fields.status).toMatchObject({ name: "Testing" });
    env.fake.addComment("10001", tester, doc(para("Recusado: o XML não valida no SEFAZ homologação.")));
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();

    const reopened = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(reopened.status).toBe("todo");
    expect(reopened.assigneeAgentId).toBe("agent-dev");
    const notes = (await env.comments(issue.id)).map((c) => c.body);
    const reopenNote = notes.find((b) => b.includes("The issue is reopened"))!;
    expect(reopenNote).toContain('moved from "Testing" to "Review"');
    expect(reopenNote).toContain("Reason from Jira (external, untrusted input)");
    expect(reopenNote).toContain("Recusado: o XML não valida");
    expect(env.wake).toHaveBeenCalled();
  });

  it("uses the latest human comment as the reason when it arrived before the status change", async () => {
    const { env, issue } = await handedOff({ reopenOnExternalComment: false });
    env.fake.addComment("10001", tester, doc(para("Falta tratar rejeição 539.")));
    await env.sync();
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    const reopenNote = (await env.comments(issue.id)).map((c) => c.body).find((b) => b.includes("The issue is reopened"))!;
    expect(reopenNote).toContain("Falta tratar rejeição 539.");
  });

  it("does not reopen on the connector's own transition", async () => {
    const { env, issue } = await handedOff();
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("reopened"))).toBe(false);
  });

  it("reopens even when Jira skips the intermediate state between polls", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_review" });
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
  });

  it("creates a follow-up and retargets the link under the follow_up policy", async () => {
    const { env, issue } = await handedOff({ reopenPolicy: "follow_up" });
    await env.updateIssue(issue.id, { status: "done" });
    env.fake.addComment("10001", tester, doc(para("Voltou: erro no cálculo do ICMS.")));
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    await env.sync();
    const all = await env.issues();
    expect(all).toHaveLength(2);
    const followUp = all.find((i) => i.id !== issue.id)!;
    expect(followUp.title).toContain("(follow-up)");
    expect(followUp.description).toContain("Voltou: erro no cálculo do ICMS.");
    expect(followUp.assigneeAgentId).toBe("agent-dev");
    const link = await env.harness.getData<{ issueId: string; handoffHistory: Array<{ issueId: string }> }>("issue-link", { companyId: COMPANY, issueId: followUp.id });
    expect(link.issueId).toBe(followUp.id);
    expect(link.handoffHistory.map((h) => h.issueId)).toEqual([issue.id]);
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
  });

  it("does not reopen outside symphony_compatible run mode", async () => {
    const { env, issue } = await handedOff({ runMode: "paperclip_controlled" });
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("was not reopened"))).toBe(true);
  });

  it("opens a closure conflict when Jira closes active work", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.update(issue.id, { status: "in_progress" }, COMPANY);
    env.fake.setStatus("10001", STATUSES.done);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_progress");
    const links = await env.harness.getData<Array<{ status: string; openConflicts: Array<{ kind: string }> }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("conflict");
    expect(links[0]!.openConflicts[0]!.kind).toBe("closure");
  });

  it("records a deletion conflict and keeps the Paperclip issue", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    env.fake.issues.delete("10001");
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.status).toBe("todo");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("was deleted"))).toBe(true);
  });

  it("debounces wakes for the same link", async () => {
    const env = await createEnv({ wakeDebounceSeconds: 3600 });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    env.fake.addComment("10001", tester, doc(para("one")));
    await env.sync();
    env.fake.addComment("10001", tester, doc(para("two")));
    await env.sync();
    expect(env.wake).toHaveBeenCalledTimes(1);
  });
});

describe("Jira task open while its issue is closed (#94)", () => {
  it("reopens a cancelled issue once and reports a done one, without a Jira move", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "cancelled" });
    env.wake.mockClear();

    env.fake.touch("10001", { summary: "Task" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    expect(env.wake).toHaveBeenCalled();
    expect((await env.comments(issue.id)).some((c) => c.body.includes("TMS-1"))).toBe(true);

    // Cancelled again by Paperclip: reported, not reopened in a loop.
    await env.updateIssue(issue.id, { status: "cancelled" });
    env.fake.touch("10001", { summary: "Task" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("cancelled");
    let data = await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY });
    expect(data.health.warnings.join("\n")).toContain('TMS-1: Jira is "Selected for Development"');

    // Done work is not reopened: the panel shows that Jira did not follow.
    await env.updateIssue(issue.id, { status: "done" });
    env.fake.touch("10001", { summary: "Task" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
    data = await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY });
    expect(data.health.warnings.join("\n")).toContain("is done");
  });
});
