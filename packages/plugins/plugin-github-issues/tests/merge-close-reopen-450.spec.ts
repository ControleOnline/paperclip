import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";

// paperclip#450: a pull request with `Closes #N` merged into the integration
// branch closed the issue as completed before QA/Security/DevOps
// (paperclip#421 by PR #422, paperclip#435 by PR #441): Working -> Done.
// The plugin reopens such an issue and keeps its stage label.
const config = { runMode: "symphony_compatible", syncMode: "bidirectional" };
const MERGE = "0123456789abcdef0123456789abcdef01234567";

async function working(labels: string[], extra: Record<string, unknown> = {}) {
  const env = await createEnv({ ...config, ...extra });
  env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug", ...labels] });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.harness.ctx.issues.update(issue.id, { status: "in_progress", checkoutRunId: null, executionRunId: null } as never, COMPANY);
  return { env, issue };
}

const reopens = (env: Awaited<ReturnType<typeof createEnv>>) =>
  env.fake.writes().filter((r) => r.method === "PATCH" && /\/issues\/1$/.test(r.url) && (r.body as { state?: string })?.state === "open");

describe("issue closed by a merged PR without production is reopened (paperclip#450)", () => {
  it("reopens the issue, keeps the stage label and opens no closure conflict", async () => {
    const { env, issue } = await working(["agent:qa", "agent:developer:done"]);
    env.fake.closeAsCompleted(1, MERGE);
    await env.sync();
    const gh = env.fake.byNumber("acme/app", 1);
    expect(gh.state).toBe("open");
    expect(gh.labels).toContain("agent:qa");
    expect(reopens(env)).toHaveLength(1);
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.status).not.toBe("done");
    const notes = (await env.comments(issue.id)).map((c) => c.body);
    expect(notes.some((b) => b.includes("paperclip#450") && b.includes(MERGE.slice(0, 12)))).toBe(true);
    expect(notes.some((b) => b.includes("in conflict"))).toBe(false);
    // The next pass sees the issue open again: no move, no second reopen.
    await env.sync();
    expect(reopens(env)).toHaveLength(1);
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).not.toBe("done");
  });

  it("reopens on the issues.closed webhook too", async () => {
    const { env } = await working(["agent:developer"]);
    env.fake.closeAsCompleted(1, MERGE);
    const event = JSON.stringify({ action: "closed", issue: { number: 1 }, repository: { full_name: "acme/app", owner: { login: "acme" } } });
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "issues" }, rawBody: event, requestId: "w450" });
    expect(env.fake.byNumber("acme/app", 1).state).toBe("open");
    expect(env.fake.byNumber("acme/app", 1).labels).toContain("agent:developer");
  });

  it("leaves an issue closed by a person (no commit) in the closure conflict", async () => {
    const { env, issue } = await working(["agent:qa"]);
    env.fake.closeAsCompleted(1, null);
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).state).toBe("closed");
    expect(reopens(env)).toHaveLength(0);
    expect((await env.comments(issue.id)).some((c) => c.body.includes("in conflict"))).toBe(true);
  });

  it("keeps a merge close with agent:devops:production (delivered)", async () => {
    const { env, issue } = await working(["agent:devops:production"]);
    env.fake.closeAsCompleted(1, MERGE);
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).state).toBe("closed");
    expect(reopens(env)).toHaveLength(0);
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
  });

  it("keeps a merge close in the governance repository (direct publication)", async () => {
    const { env } = await working([], { governance: { repository: "app", path: "board.json" } });
    env.fake.closeAsCompleted(1, MERGE);
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).state).toBe("closed");
    expect(reopens(env)).toHaveLength(0);
  });

  it("reads the events only when the issue just closed", async () => {
    const { env } = await working(["agent:qa"]);
    env.fake.closeAsCompleted(1, null);
    await env.sync();
    const eventReads = () => env.fake.requests.filter((r) => r.method === "GET" && r.url.includes("/issues/1/events")).length;
    expect(eventReads()).toBe(1);
    env.fake.touch(1, { labels: ["paperclip", "bug", "agent:security"] });
    await env.sync();
    expect(eventReads()).toBe(1);
  });
});
