import { describe, expect, it } from "vitest";
import { SYNC_JOB_KEY } from "../src/manifest.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";
import { REPO, SERVICE_LOGIN } from "./fake-github.js";

const URL = `https://github.com/${REPO}/issues/1`;
const POINTER = `Leia a task ${REPO}#1 inteira no GitHub (${URL}), **incluindo todos os comentários**, e execute conforme o seu escopo.`;

async function imported(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addIssue({ number: 1, title: "Task", body: "secret scope text", labels: ["paperclip", "bug"] });
  env.fake.addComment(1, "requester", "first comment text");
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
  it("imports only a pointer to the GitHub issue, without body or comments", async () => {
    const { env, issue } = await imported();
    expect(issue.description).toBe(POINTER);
    expect(issue.title).toBe(`[${REPO}#1] Task`);
    expect(env.wake).toHaveBeenCalledTimes(1);
    expect((await env.comments(issue.id)).map((c) => c.body).join("\n")).not.toContain("first comment text");
  });

  it("keeps the pointer when the GitHub body changes, and follows the title", async () => {
    const { env } = await imported();
    env.fake.touch(1, { body: "new scope text" });
    await env.sync();
    expect((await env.issues())[0]!.description).toBe(POINTER);
    env.fake.touch(1, { title: "Task v2" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.title).toBe(`[${REPO}#1] Task v2`);
    expect(issue.description).toBe(POINTER);
  });

  it("points at a new comment on open work and wakes the assignee, without copying it", async () => {
    const { env, issue } = await imported();
    env.wake.mockClear();
    env.fake.addComment(1, "requester", "please also cover case B");
    await env.sync();
    const bodies = (await env.comments(issue.id)).map((c) => c.body);
    const note = bodies.find((b) => b.includes(`Há comentário novo na task ${REPO}#1`))!;
    expect(note).toContain(`${URL}#issuecomment-`);
    expect(note).toContain(`Releia a task ${REPO}#1 inteira no GitHub, incluindo os comentários novos`);
    expect(bodies.join("\n")).not.toContain("please also cover case B");
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "github_external_comment" }));
  });

  for (const status of ["in_review", "done"] as const) {
    it(`reopens a ${status} issue on a new human comment and wakes the assignee`, async () => {
      const { env, issue } = await handedOff(status);
      env.fake.addComment(1, "requester", "not what I asked for");
      await env.sync();
      expect((await env.issues())[0]!.status).toBe("todo");
      const bodies = (await env.comments(issue.id)).map((c) => c.body);
      const note = bodies.find((b) => b.includes("foi **rejeitada**"))!;
      expect(note).toMatch(new RegExp(`^A task ${REPO}#1 foi \\*\\*rejeitada\\*\\*\\. Leia os motivos em ${URL}#issuecomment-\\S+ e dê atenção a todos os comentários da task antes de executar conforme o seu escopo\\.$`));
      expect(bodies.join("\n")).not.toContain("not what I asked for");
      expect(env.wake).toHaveBeenCalledTimes(1);
      expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "github_issue_reopened" }));
    });
  }

  it("ignores the connector's own comments, bots, sync markers, and commands on finished work", async () => {
    const { env, issue } = await handedOff("in_review");
    env.fake.addComment(1, SERVICE_LOGIN, "connector note");
    env.fake.addComment(1, "ci-helper[bot]", "build passed");
    env.fake.addComment(1, "requester", "<!-- pc-github-sync:other --> mirrored note");
    env.fake.addComment(1, "requester", "/paperclip status");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect(env.wake).not.toHaveBeenCalled();
    expect((await env.comments(issue.id)).some((c) => c.body.includes("rejeitada"))).toBe(false);
  });

  it("does not reopen on a comment when reopenOnExternalComment is off", async () => {
    const { env, issue } = await handedOff("in_review", { reopenOnExternalComment: false });
    env.fake.addComment(1, "requester", "looks good");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("Há comentário novo"))).toBe(true);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("links the issue itself when GitHub reopens it without a new comment", async () => {
    const { env, issue } = await handedOff("done");
    env.fake.touch(1, { state: "closed" });
    await env.sync();
    env.fake.touch(1, { state: "open" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    const notes = (await env.comments(issue.id)).map((c) => c.body).filter((b) => b.includes("rejeitada"));
    expect(notes).toEqual([`A task ${REPO}#1 foi **rejeitada**. Leia os motivos em ${URL} e dê atenção a todos os comentários da task antes de executar conforme o seu escopo.`]);
  });

  it("reopens the same task under a legacy follow_up config, rejection by pointer (#278)", async () => {
    const { env, issue } = await handedOff("done", { reopenPolicy: "follow_up" });
    env.fake.addComment(1, "requester", "wrong total");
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

  it("swaps a legacy full body for the pointer, and keeps a Paperclip edit without a conflict", async () => {
    const env = await createEnv({ importBody: "full" });
    env.fake.addIssue({ number: 1, title: "Task", body: "scope", labels: ["paperclip"] });
    env.fake.addIssue({ number: 2, title: "Other", body: "scope", labels: ["paperclip"] });
    await env.sync();
    const edited = (await env.issues()).find((i) => i.title.includes("#2"))!;
    await env.harness.ctx.issues.update(edited.id, { description: "edited in Paperclip" }, COMPANY);
    env.harness.setConfig(baseConfig());
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "manual" });
    const after = await env.issues();
    expect(after.find((i) => i.title.includes("#1"))!.description).toBe(POINTER);
    expect(after.find((i) => i.id === edited.id)!.description).toBe("edited in Paperclip");
    const links = await env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links.map((l) => l.status)).not.toContain("conflict");
  });
});
