import { describe, expect, it } from "vitest";
import { SYNC_JOB_KEY } from "../src/manifest.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";
import { LISTS, SERVICE_MEMBER } from "./fake-trello.js";

const URL = "https://trello.com/c/card-1/1";
const POINTER = `Leia a task #1 inteira no Trello (${URL}), **incluindo todos os comentários**, e execute conforme o seu escopo.`;

async function imported(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", desc: "secret scope text", list: LISTS.ready });
  env.fake.addComment("card-1", "first comment text");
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
  it("imports only a pointer to the card, without description or comments", async () => {
    const { env, issue } = await imported();
    expect(issue.description).toBe(POINTER);
    expect(issue.title).toBe("[#1] Task");
    expect(env.wake).toHaveBeenCalledTimes(1);
    expect((await env.comments(issue.id)).map((c) => c.body).join("\n")).not.toContain("first comment text");
  });

  it("keeps the pointer when the card description changes, and follows the title", async () => {
    const { env } = await imported();
    env.fake.cards.get("card-1")!.desc = "new scope text";
    await env.sync();
    expect((await env.issues())[0]!.description).toBe(POINTER);
    env.fake.cards.get("card-1")!.name = "Task v2";
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.title).toBe("[#1] Task v2");
    expect(issue.description).toBe(POINTER);
  });

  it("points at a new comment on open work and wakes the assignee, without copying it", async () => {
    const { env, issue } = await imported();
    env.wake.mockClear();
    env.fake.addComment("card-1", "please also cover case B");
    await env.sync();
    const bodies = (await env.comments(issue.id)).map((c) => c.body);
    const note = bodies.find((b) => b.includes("Há comentário novo na task #1"))!;
    expect(note).toContain(`${URL}#comment-`);
    expect(note).toContain("Releia a task #1 inteira no Trello, incluindo os comentários novos");
    expect(bodies.join("\n")).not.toContain("please also cover case B");
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "trello_external_comment" }));
  });

  for (const status of ["in_review", "done"] as const) {
    it(`reopens a ${status} issue on a new human comment and wakes the assignee`, async () => {
      const { env, issue } = await handedOff(status);
      env.fake.addComment("card-1", "not what I asked for");
      await env.sync();
      expect((await env.issues())[0]!.status).toBe("todo");
      const bodies = (await env.comments(issue.id)).map((c) => c.body);
      const note = bodies.find((b) => b.includes("foi **rejeitada**"))!;
      expect(note).toMatch(/^A task #1 foi \*\*rejeitada\*\*\. Leia os motivos em https:\/\/trello\.com\/c\/card-1\/1#comment-\S+ e dê atenção a todos os comentários da task antes de executar conforme o seu escopo\.$/);
      expect(bodies.join("\n")).not.toContain("not what I asked for");
      expect(env.wake).toHaveBeenCalledTimes(1);
      expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "trello_card_reopened" }));
    });
  }

  it("ignores the connector's own comments on finished work", async () => {
    const { env, issue } = await handedOff("in_review");
    env.fake.addComment("card-1", "Status from Paperclip\n\n[pc-trello-sync:trello:x:co-1]", SERVICE_MEMBER);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect(env.wake).not.toHaveBeenCalled();
    expect((await env.comments(issue.id)).some((c) => c.body.includes("rejeitada"))).toBe(false);
  });

  it("does not reopen on a comment when reopenOnExternalComment is off", async () => {
    const { env, issue } = await handedOff("in_review", { reopenOnExternalComment: false });
    env.fake.addComment("card-1", "looks good");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_review");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("Há comentário novo"))).toBe(true);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("reopens on a reopen list with a single pointer note, linking the card without a new comment", async () => {
    const { env, issue } = await handedOff("done");
    env.fake.move("card-1", LISTS.deploy);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    const notes = (await env.comments(issue.id)).map((c) => c.body).filter((b) => b.includes("rejeitada"));
    expect(notes).toEqual([`A task #1 foi **rejeitada**. Leia os motivos em ${URL} e dê atenção a todos os comentários da task antes de executar conforme o seu escopo.`]);
    expect(env.wake).toHaveBeenCalledTimes(1);
  });

  it("reopens the same task under a legacy follow_up config, rejection by pointer (#278)", async () => {
    const { env, issue } = await handedOff("done", { reopenPolicy: "follow_up" });
    env.fake.addComment("card-1", "wrong total");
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

  it("swaps a legacy full body for the pointer, and keeps a Paperclip edit", async () => {
    const env = await createEnv({ importBody: "full" });
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", desc: "scope", list: LISTS.ready });
    env.fake.addCard({ id: "card-2", idShort: 2, name: "Other", desc: "scope", list: LISTS.ready });
    await env.sync();
    const edited = (await env.issues()).find((i) => i.title.includes("#2"))!;
    await env.harness.ctx.issues.update(edited.id, { description: "edited in Paperclip" }, COMPANY);
    env.harness.setConfig(baseConfig());
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "manual" });
    const after = await env.issues();
    expect(after.find((i) => i.title.includes("#1"))!.description).toBe(POINTER);
    expect(after.find((i) => i.id === edited.id)!.description).toBe("edited in Paperclip");
    expect((await env.comments(edited.id)).some((c) => c.body.includes("was not overwritten"))).toBe(false);
  });
});
