import { describe, expect, it } from "vitest";
import { REPO } from "./fake-github.js";
import { COMPANY, createEnv } from "./env.js";

async function imported(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addIssue({ number: 1, title: "Task", body: "scope", labels: ["paperclip", "bug"] });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.harness.ctx.issues.createComment(issue.id, "Implementei o endpoint, cc @someone.", COMPANY, { authorAgentId: "agent-dev" });
  return { env, issue };
}

describe("write-back policy", () => {
  it("never writes to GitHub in import_only mode", async () => {
    const { env, issue } = await imported();
    await env.updateIssue(issue.id, { status: "in_review" });
    await env.sync();
    expect(env.fake.writes()).toHaveLength(0);
  });

  it("posts a backlink, applies label transitions, and posts the result without pinging people", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    const backlink = env.fake.postedComments(1);
    expect(backlink).toHaveLength(1);
    expect(backlink[0]!.body).toContain(`https://paperclip.test/ACME/issues/${issue.id}`);
    expect(backlink[0]!.body).toContain("<!-- pc-github-sync:");
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.byNumber(REPO, 1).labels).toContain("in-progress");
    await env.updateIssue(issue.id, { status: "in_review" });
    const gh = env.fake.byNumber(REPO, 1);
    expect(gh.labels).toContain("review");
    expect(gh.labels).not.toContain("in-progress");
    const posted = env.fake.postedComments(1).map((c) => c.body);
    expect(posted.at(-1)).toContain("Developer via Paperclip: work is ready for review.");
    expect(posted.at(-1)).toContain("Implementei o endpoint");
    expect(posted.at(-1)).toContain("@​someone");
  });

  it("does not re-post on replayed events and does not import its own comments", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    await env.updateIssue(issue.id, { status: "in_review" });
    await env.harness.emit("issue.updated", {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
    await env.harness.emit("issue.updated", {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
    await env.sync();
    expect(env.fake.postedComments(1)).toHaveLength(2);
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("GitHub comment"))).toHaveLength(0);
    expect((await env.issues())[0]!.status).toBe("in_review");
  });

  it("leaves closing to GitHub users unless allowPaperclipClosure is on", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    await env.updateIssue(issue.id, { status: "done" });
    expect(env.fake.byNumber(REPO, 1).state).toBe("open");
    expect(env.fake.postedComments(1).at(-1)!.body).toContain("Closing the GitHub issue is left to GitHub users");

    const second = await imported({ syncMode: "bidirectional", writeBack: { allowPaperclipClosure: true } });
    await second.env.updateIssue(second.issue.id, { status: "done" });
    expect(second.env.fake.byNumber(REPO, 1).state).toBe("closed");
    await second.env.sync();
    const links = await second.env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("healthy");
  });

  it("moves the GitHub Project column on a mapped status", async () => {
    const env = await createEnv({
      syncMode: "bidirectional",
      labels: [],
      project: { number: 7, columns: ["Ready"] },
      writeBack: { postBacklink: false, transitions: [{ paperclipStatus: "in_review", column: "In review" }] },
    });
    env.fake.addIssue({ number: 1, title: "Task" });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.columnMoves).toEqual([{ itemId: `item-${env.fake.byNumber(REPO, 1).node_id}`, optionId: "opt-review" }]);
    await env.sync();
    expect((await env.comments(issue.id)).some((c) => c.body.includes("moved from"))).toBe(false);
  });

  it("reopens finished work when GitHub reopens the issue (full body)", async () => {
    const { env, issue } = await imported({ importBody: "full" });
    await env.harness.ctx.issues.update(issue.id, { status: "done" }, COMPANY);
    env.fake.touch(1, { state: "closed" });
    await env.sync();
    env.fake.touch(1, { state: "open" });
    env.fake.addComment(1, "luiz", "Ainda falha no XML");
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.status).toBe("todo");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("The issue is reopened"))).toBe(true);
  });

  it("opens a closure conflict when GitHub closes active work", async () => {
    const { env, issue } = await imported();
    await env.harness.ctx.issues.update(issue.id, { status: "in_progress" }, COMPANY);
    env.fake.touch(1, { state: "closed" });
    await env.sync();
    const links = await env.harness.getData<Array<{ status: string; openConflicts: Array<{ kind: string }> }>>("links", { companyId: COMPANY });
    expect(links[0]!.openConflicts.map((c) => c.kind)).toEqual(["closure"]);
    expect((await env.issues())[0]!.status).toBe("in_progress");
  });

  it("answers strict commands in GitHub when writes are allowed", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    env.fake.addComment(1, "luiz", "/paperclip assign @qa");
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
    env.fake.addComment(1, "luiz", "/paperclip assign nobody-here");
    await env.sync();
    const replies = env.fake.postedComments(1).map((c) => c.body);
    expect(replies.some((r) => r.includes("Assigned to QA by luiz"))).toBe(true);
    expect(replies.some((r) => r.includes("rejected"))).toBe(true);
    expect((await env.issues())[0]!.id).toBe(issue.id);
  });

  it("pauses and resumes a link with commands", async () => {
    const { env } = await imported();
    env.fake.addComment(1, "luiz", "/paperclip pause");
    await env.sync();
    env.fake.touch(1, { state: "closed" });
    await env.sync();
    const links = await env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("paused");
    await env.harness.performAction("resume-link", { companyId: COMPANY, externalTaskId: String(env.fake.byNumber(REPO, 1).id) });
    await env.sync();
    const after = await env.harness.getData<Array<{ openConflicts: Array<{ kind: string }> }>>("links", { companyId: COMPANY });
    expect(after[0]!.openConflicts.map((c) => c.kind)).toEqual(["closure"]);
  });
});
