import { describe, expect, it } from "vitest";
import { SERVICE_ACCOUNT, SITE, STATUSES, doc, para } from "./fake-jira.js";
import { SYNC_JOB_KEY } from "../src/manifest.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";

const human = { accountId: "acc-human", displayName: "Requester" };
const POINTER = `Leia a task TMS-1 inteira no Jira (${SITE}/browse/TMS-1), **incluindo todos os comentários**, e execute conforme o seu escopo.`;

async function imported(overrides: Record<string, unknown> = {}) {
  const env = await createEnv({ syncMode: "bidirectional", ...overrides });
  env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("secret scope text")) });
  env.fake.addComment("10001", human, doc(para("first comment text")));
  await env.sync();
  const issue = (await env.issues())[0]!;
  return { env, issue };
}

async function handedOff(status: "in_review" | "done", overrides: Record<string, unknown> = {}) {
  const { env, issue } = await imported(overrides);
  await env.updateIssue(issue.id, { status });
  await env.sync();
  env.wake.mockClear();
  return { env, issue };
}

describe("pointer body (default, #55)", () => {
  it("imports only a pointer to the Jira task, without description or comments", async () => {
    const { issue, env } = await imported();
    expect(issue.description).toBe(POINTER);
    expect(issue.title).toBe("[TMS-1] Task");
    expect(env.wake).toHaveBeenCalledTimes(1);
    const bodies = (await env.comments(issue.id)).map((c) => c.body).join("\n");
    expect(bodies).not.toContain("first comment text");
  });

  it("keeps the pointer when the Jira description changes, and follows the title", async () => {
    const { env } = await imported();
    env.fake.touch("10001", { description: doc(para("new scope text")) });
    await env.sync();
    expect((await env.issues())[0]!.description).toBe(POINTER);
    env.fake.touch("10001", { summary: "Task v2" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.title).toBe("[TMS-1] Task v2");
    expect(issue.description).toBe(POINTER);
  });

  it("points at a new comment on open work and wakes the assignee, without copying it", async () => {
    const { env, issue } = await imported();
    env.wake.mockClear();
    env.fake.addComment("10001", human, doc(para("please also cover case B")));
    await env.sync();
    const bodies = (await env.comments(issue.id)).map((c) => c.body);
    const note = bodies.find((b) => b.includes("Há comentário novo na task TMS-1"))!;
    expect(note).toContain("focusedCommentId=");
    expect(note).toContain("Releia a task TMS-1 inteira no Jira, incluindo os comentários novos");
    expect(bodies.join("\n")).not.toContain("please also cover case B");
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "jira_external_comment" }));
    expect((await env.issues())[0]!.status).toBe("todo");
  });

  for (const status of ["in_review", "done"] as const) {
    it(`reopens a ${status} issue on a new human comment and wakes the assignee`, async () => {
      const { env, issue } = await handedOff(status);
      env.fake.addComment("10001", human, doc(para("not what I asked for")));
      await env.sync();
      const reopened = (await env.issues())[0]!;
      expect(reopened.status).toBe("todo");
      const bodies = (await env.comments(issue.id)).map((c) => c.body);
      const note = bodies.find((b) => b.includes("foi **rejeitada**"))!;
      expect(note).toMatch(/^A task TMS-1 foi \*\*rejeitada\*\*\. Leia os motivos em https:\/\/example\.atlassian\.net\/browse\/TMS-1\?focusedCommentId=\S+ e dê atenção a todos os comentários da task antes de executar conforme o seu escopo\.$/);
      expect(bodies.join("\n")).not.toContain("not what I asked for");
      expect(env.wake).toHaveBeenCalledTimes(1);
      expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "jira_task_reopened" }));
    });
  }

  it("ignores the connector's own comments, app accounts, sync markers, and commands on finished work", async () => {
    const { env, issue } = await handedOff("in_review");
    env.fake.addComment("10001", { accountId: SERVICE_ACCOUNT, displayName: "Paperclip Bot" }, doc(para("bot note")));
    env.fake.addComment("10001", { accountId: "acc-app", displayName: "Automation", accountType: "app" }, doc(para("automation note")));
    env.fake.addComment("10001", human, doc(para("[pc-jira-sync:other] mirrored note")));
    env.fake.addComment("10001", human, doc(para("/paperclip status")));
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect(env.wake).not.toHaveBeenCalled();
    expect((await env.comments(issue.id)).some((c) => c.body.includes("rejeitada"))).toBe(false);
  });

  it("does not reopen on a comment when reopenOnExternalComment is off", async () => {
    const { env, issue } = await handedOff("in_review", { reopenOnExternalComment: false });
    env.fake.addComment("10001", human, doc(para("looks good")));
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("Há comentário novo"))).toBe(true);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("reopens on a reopen status with a single pointer note, linking the rejection comment", async () => {
    const { env, issue } = await handedOff("in_review");
    env.fake.addComment("10001", human, doc(para("rejected: missing field")));
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    const notes = (await env.comments(issue.id)).map((c) => c.body).filter((b) => b.includes("rejeitada"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("focusedCommentId=");
    expect(env.wake).toHaveBeenCalledTimes(1);
  });

  it("links the task itself when a reopen status comes without a new comment", async () => {
    const { env, issue } = await handedOff("done");
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    const note = (await env.comments(issue.id)).map((c) => c.body).find((b) => b.includes("rejeitada"))!;
    expect(note).toContain(`Leia os motivos em ${SITE}/browse/TMS-1 e dê atenção`);
  });

  it("reopens the same task under a legacy follow_up config, rejection by pointer (#278)", async () => {
    const { env, issue } = await handedOff("done", { reopenPolicy: "follow_up" });
    env.fake.addComment("10001", human, doc(para("wrong total")));
    await env.sync();
    await env.sync();
    const all = await env.issues();
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe(issue.id);
    expect(all[0]!.status).toBe("todo");
    expect(all[0]!.description).toContain(POINTER);
    expect(all[0]!.description).not.toContain("secret scope text");
    const notes = (await env.comments(issue.id)).map((c) => c.body);
    expect(notes.some((b) => b.includes("foi **rejeitada**"))).toBe(true);
    expect(notes.join("\n")).not.toContain("wrong total");
  });
});

describe("pointer body upgrade", () => {
  it("swaps a legacy full body for the pointer, and keeps a Paperclip edit without a conflict", async () => {
    const env = await createEnv({ importBody: "full" });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("scope")) });
    env.fake.addIssue({ id: "10002", key: "TMS-2", summary: "Other", description: doc(para("scope")) });
    await env.sync();
    const edited = (await env.issues()).find((i) => i.title.includes("TMS-2"))!;
    await env.harness.ctx.issues.update(edited.id, { description: "edited in Paperclip" }, COMPANY);
    env.harness.setConfig(baseConfig());
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "manual" });
    const after = await env.issues();
    expect(after.find((i) => i.title.includes("TMS-1"))!.description).toBe(POINTER);
    expect(after.find((i) => i.id === edited.id)!.description).toBe("edited in Paperclip");
    const links = await env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links.map((l) => l.status)).not.toContain("conflict");
  });
});
