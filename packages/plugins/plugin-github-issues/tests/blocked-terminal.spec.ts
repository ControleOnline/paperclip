import { describe, expect, it } from "vitest";
import { REPO } from "./fake-github.js";
import { COMPANY, createEnv } from "./env.js";

type LinkView = { status: string; openConflicts: Array<{ kind: string }> };

async function blockedTask(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addIssue({ number: 1, title: "Task", body: "scope", labels: ["paperclip", "bug"] });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.harness.ctx.issues.update(issue.id, { status: "blocked" }, COMPANY);
  return { env, issue };
}

const links = (env: Awaited<ReturnType<typeof createEnv>>) => env.harness.getData<LinkView[]>("links", { companyId: COMPANY });

// paperclip#285: a Blocked mirror no longer stays in conflict forever when
// GitHub ends the issue, and it follows the #571 production gate.
describe("blocked task and terminal GitHub state (paperclip#285)", () => {
  it("keeps the closure conflict when a blocked task closes as completed without the production tag", async () => {
    const { env, issue } = await blockedTask();
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("blocked");
    expect((await links(env))[0]!.openConflicts.map((c) => c.kind)).toEqual(["closure"]);
    expect((await env.comments(issue.id)).some((c) => c.body.includes("in conflict"))).toBe(true);
  });

  it("marks a blocked task done when it closes as completed with the production tag", async () => {
    const { env } = await blockedTask();
    env.fake.touch(1, { state: "closed", state_reason: "completed", labels: ["paperclip", "bug", "agent:devops:production"] });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
    expect((await links(env))[0]!.openConflicts).toEqual([]);
  });

  it("heals a blocked task's closure conflict once the production tag lands", async () => {
    const { env } = await blockedTask();
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    env.fake.touch(1, { labels: ["paperclip", "bug", "agent:devops:production"] });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
    const after = (await links(env))[0]!;
    expect(after.openConflicts).toEqual([]);
    expect(after.status).toBe("healthy");
  });

  it("cancels a blocked task when GitHub closes the issue as not planned", async () => {
    const { env } = await blockedTask();
    env.fake.touch(1, { state: "closed", state_reason: "not_planned" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("cancelled");
    expect((await links(env))[0]!.openConflicts).toEqual([]);
  });

  it("settles an open closure conflict once the task was closed by someone else", async () => {
    const { env, issue } = await blockedTask();
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    expect((await links(env))[0]!.openConflicts.map((c) => c.kind)).toEqual(["closure"]);
    // An operator closes the task by hand: the stuck conflict settles on the next pass.
    await env.harness.ctx.issues.update(issue.id, { status: "done" }, COMPANY);
    env.fake.touch(1, { title: "Task (edited)" });
    await env.sync();
    const after = (await links(env))[0]!;
    expect(after.openConflicts).toEqual([]);
    expect(after.status).toBe("healthy");
    expect((await env.issues())[0]!.status).toBe("done");
  });
});

describe("deleted GitHub issue (paperclip#285)", () => {
  async function deleted(status: string, hideRepo = false) {
    const { env, issue } = await blockedTask();
    await env.harness.ctx.issues.update(issue.id, { status } as never, COMPANY);
    env.fake.remove(1);
    if (hideRepo) env.fake.hiddenRepos.add(REPO);
    for (let i = 0; i < 3; i += 1) await env.sync();
    return { env, issue };
  }

  it("cancels a blocked task whose GitHub issue was deleted", async () => {
    const { env, issue } = await deleted("blocked");
    expect((await env.issues())[0]!.status).toBe("cancelled");
    expect((await links(env))[0]!.openConflicts).toEqual([]);
    expect((await env.comments(issue.id)).some((c) => c.body.includes("was cancelled"))).toBe(true);
  });

  it("keeps the deletion conflict when the repository is not readable (lost access)", async () => {
    const { env } = await deleted("blocked", true);
    expect((await env.issues())[0]!.status).toBe("blocked");
    expect((await links(env))[0]!.openConflicts.map((c) => c.kind)).toEqual(["deletion"]);
  });

  it("keeps the deletion conflict for work in progress", async () => {
    const { env } = await deleted("in_progress");
    expect((await env.issues())[0]!.status).toBe("in_progress");
    expect((await links(env))[0]!.openConflicts.map((c) => c.kind)).toEqual(["deletion"]);
  });
});
