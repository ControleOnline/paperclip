import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";

// paperclip#318 (#190 / CON-1247, #225 / CON-1338, #204 / CON-1350): the agent
// posts its closing comment with the shared (human) credential and marks the
// task done seconds later. A late poll imported that comment as a new human
// comment on a done task and reopened it as rejected.

async function imported(state: "open" | "closed" = "open") {
  const env = await createEnv();
  env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug"], state });
  await env.sync();
  const issue = (await env.issues())[0]!;
  return { env, issue };
}

async function finish(env: Awaited<ReturnType<typeof createEnv>>, issueId: string, patch: Record<string, unknown>, emit = true) {
  env.clock.advance(8_000);
  await env.harness.ctx.issues.update(issueId, patch as never, COMPANY);
  if (emit) await env.harness.emit("issue.updated", {}, { entityId: issueId, entityType: "issue", companyId: COMPANY });
}

async function rejected(env: Awaited<ReturnType<typeof createEnv>>, issueId: string) {
  return (await env.comments(issueId)).some((c) => c.body.includes("foi **rejeitada**"));
}

describe("closing comment never reopens a finished task (paperclip#318)", () => {
  for (const status of ["done", "in_review"] as const) {
    it(`ignores the agent's closing comment written just before ${status} on an open issue`, async () => {
      const { env, issue } = await imported();
      env.fake.addComment(1, "luizkim", "Entregue: PR #12 mergeado, tags aplicadas.", undefined, "OWNER");
      await finish(env, issue.id, { status });
      env.wake.mockClear();
      env.clock.advance(2 * 60 * 60_000);
      env.fake.touch(1, {});
      await env.sync();
      expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe(status);
      expect(await rejected(env, issue.id)).toBe(false);
      expect(env.wake).not.toHaveBeenCalled();
    });
  }

  it("uses Paperclip's completedAt when the status event was missed", async () => {
    const { env, issue } = await imported();
    env.fake.addComment(1, "luizkim", "Entregue.", undefined, "OWNER");
    env.clock.advance(8_000);
    await finish(env, issue.id, { status: "done", completedAt: env.clock.now() }, false);
    env.wake.mockClear();
    env.fake.touch(1, {});
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
    expect(await rejected(env, issue.id)).toBe(false);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("#190 regression: closing comment, issue closed, done seconds later, late poll", async () => {
    const { env, issue } = await imported();
    env.fake.addComment(1, "luizkim", "Fechando: entregue em produção.", undefined, "OWNER");
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await finish(env, issue.id, { status: "done" });
    env.wake.mockClear();
    env.clock.advance(2 * 60 * 60_000);
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
    expect(await rejected(env, issue.id)).toBe(false);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("still reopens on a person's comment written after done on an open issue", async () => {
    const { env, issue } = await imported();
    env.fake.addComment(1, "luizkim", "Entregue.", undefined, "OWNER");
    await finish(env, issue.id, { status: "done" });
    await env.sync();
    env.wake.mockClear();
    env.clock.advance(60_000);
    env.fake.addComment(1, "requester", "Não é o que pedi: falta o caso B.");
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("todo");
    expect(await rejected(env, issue.id)).toBe(true);
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "github_issue_reopened" }));
  });
});
