import { describe, expect, it } from "vitest";
import { adfPlainText } from "../src/adf.js";
import { STATUSES, doc, para } from "./fake-jira.js";
import { COMPANY, createEnv } from "./env.js";

const human = { accountId: "acc-luiz", displayName: "Luiz" };

async function imported(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("scope")) });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.harness.ctx.issues.createComment(issue.id, "Implementei o endpoint e os testes passaram.", COMPANY, { authorAgentId: "agent-dev" });
  return { env, issue };
}

describe("write-back policy", () => {
  it("never writes to Jira in import_only mode", async () => {
    const { env, issue } = await imported();
    await env.updateIssue(issue.id, { status: "in_review" });
    await env.sync();
    expect(env.fake.writes()).toHaveLength(0);
  });

  it("sets a backlink, projects in_review through the mapped transition, and posts the result", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    expect(env.fake.remoteLinks).toEqual([{ issueId: "10001", globalId: `paperclip:issue:${issue.id}`, url: `https://paperclip.test/TMS/issues/${issue.id}` }]);
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.transitionsApplied).toEqual([{ issueId: "10001", transitionId: "31" }]);
    const posted = env.fake.postedComments("10001").map((c) => adfPlainText(c.body));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("Developer via Paperclip: work is ready for review.");
    expect(posted[0]).toContain("Implementei o endpoint");
    expect(posted[0]).toContain("[pc-jira-sync:");
  });

  it("does not re-post on replayed events and does not import its own comments", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    await env.updateIssue(issue.id, { status: "in_review" });
    await env.harness.emit("issue.updated", {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
    await env.harness.emit("issue.updated", {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
    await env.sync();
    expect(env.fake.postedComments("10001")).toHaveLength(1);
    expect(env.fake.transitionsApplied).toHaveLength(1);
    const mirrored = (await env.comments(issue.id)).filter((c) => c.body.includes("Jira comment"));
    expect(mirrored).toHaveLength(0);
    expect((await env.issues())[0]!.status).toBe("in_review");
  });

  it("never transitions a task out of a protected status, read live right before the transition (#62)", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional", writeBack: {
      protectedStatuses: ["Testing", STATUSES.review.id],
      transitions: [{ paperclipStatus: "in_progress", transition: "21" }, { paperclipStatus: "in_review", transition: "31" }],
    } });
    // Approved in Jira after the last sync: the cache still shows the old status.
    env.fake.setStatus("10001", STATUSES.review);
    await env.updateIssue(issue.id, { status: "in_progress" });
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.transitionsApplied).toEqual([]);

    // A status outside the list is still projected.
    env.fake.setStatus("10001", STATUSES.selected);
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.transitionsApplied).toEqual([{ issueId: "10001", transitionId: "21" }]);
  });

  it("keeps Jira closure to Jira users unless allowPaperclipClosure is on", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    await env.updateIssue(issue.id, { status: "done" });
    expect(env.fake.transitionsApplied).toHaveLength(0);
    expect(adfPlainText(env.fake.postedComments("10001")[0]!.body)).toContain("Closing the Jira task is left to Jira users");

    const second = await imported({ syncMode: "bidirectional", writeBack: { allowPaperclipClosure: true, transitions: [{ paperclipStatus: "done", transition: "41" }] } });
    await second.env.updateIssue(second.issue.id, { status: "done" });
    expect(second.env.fake.transitionsApplied).toEqual([{ issueId: "10001", transitionId: "41" }]);
  });

  it("only comments when projectStatus is off or the transition is not mapped", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional", writeBack: { projectStatus: false, transitions: [{ paperclipStatus: "in_review", transition: "Testing" }] } });
    await env.updateIssue(issue.id, { status: "in_progress" });
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.transitionsApplied).toHaveLength(0);
    const posted = env.fake.postedComments("10001").map((c) => adfPlainText(c.body));
    expect(posted[0]).toContain("started work");
    expect(posted[1]).toContain("ready for review");
  });

  it("respects postResultComment and postProgressComments toggles", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional", writeBack: { postResultComment: false, postProgressComments: false, postBacklink: false, transitions: [{ paperclipStatus: "in_review", transition: "Testing" }] } });
    await env.updateIssue(issue.id, { status: "in_progress" });
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.postedComments("10001")).toHaveLength(0);
    expect(env.fake.remoteLinks).toHaveLength(0);
    expect(env.fake.transitionsApplied).toEqual([{ issueId: "10001", transitionId: "31" }]);
  });

  it("answers strict commands in Jira when writes are allowed", async () => {
    const { env, issue } = await imported({ syncMode: "bidirectional" });
    env.fake.addComment("10001", human, doc(para("/paperclip assign qa")));
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
    env.fake.addComment("10001", human, doc(para("/paperclip assign nobody-here")));
    await env.sync();
    const replies = env.fake.postedComments("10001").map((c) => adfPlainText(c.body));
    expect(replies.some((r) => r.includes("Assigned to QA by Luiz"))).toBe(true);
    expect(replies.some((r) => r.includes("rejected"))).toBe(true);
    expect((await env.issues())[0]!.id).toBe(issue.id);
  });

  it("pauses and resumes a link with commands", async () => {
    const { env } = await imported();
    env.fake.addComment("10001", human, doc(para("/paperclip pause")));
    await env.sync();
    env.fake.setStatus("10001", STATUSES.done);
    await env.sync();
    const links = await env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("paused");
    await env.harness.performAction("resume-link", { companyId: COMPANY, externalTaskId: "10001" });
    await env.sync();
    const after = await env.harness.getData<Array<{ status: string; openConflicts: Array<{ kind: string }> }>>("links", { companyId: COMPANY });
    expect(after[0]!.openConflicts.map((c) => c.kind)).toEqual(["closure"]);
  });
});
