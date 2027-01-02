import { describe, expect, it, vi } from "vitest";
import { ADF_COMMENT_FORMAT, ADF_COMMENT_MAX_CHARS, adfPlainText, sanitizeCommentText, textToAdf } from "../src/adf.js";
import { JiraClient, JiraError, basicEndpoint } from "../src/jira-client.js";
import { LINK_ENTITY_TYPE } from "../src/link-store.js";
import { SYNC_JOB_KEY } from "../src/manifest.js";
import { doc, para } from "./fake-jira.js";
import { COMPANY, createEnv } from "./env.js";

describe("one assignee per issue (#82)", () => {
  it("clears the user when the sync assigns an agent, so the host does not reject the update", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", rules: [{ kind: "label", match: "needs-qa", agentId: "agent-qa" }] } });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("scope")) });
    await env.sync();
    const issue = (await env.issues())[0]!;
    // A person took the issue over in Paperclip.
    await env.harness.ctx.issues.update(issue.id, { assigneeAgentId: null, assigneeUserId: "user-luiz" } as never, COMPANY);

    // The host refuses an issue with both assignees, like the real one.
    const original = env.harness.ctx.issues.update.bind(env.harness.ctx.issues);
    const update = vi.spyOn(env.harness.ctx.issues, "update").mockImplementation(async (id, patch, companyId) => {
      const current = (await env.harness.ctx.issues.get(id, companyId!))!;
      const p = patch as { assigneeAgentId?: string | null; assigneeUserId?: string | null };
      const agent = p.assigneeAgentId !== undefined ? p.assigneeAgentId : current.assigneeAgentId;
      const user = p.assigneeUserId !== undefined ? p.assigneeUserId : current.assigneeUserId;
      if (agent && user) throw new Error("Issue can only have one assignee");
      return original(id, patch, companyId);
    });

    // Jira routes the task to QA by label.
    env.fake.issues.get("10001")!.fields.labels = ["needs-qa"];
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "manual" });

    const reassigned = update.mock.calls.filter(([, patch]) => (patch as { assigneeAgentId?: unknown }).assigneeAgentId);
    expect(reassigned.length).toBeGreaterThan(0);
    for (const [, patch] of reassigned) expect((patch as { assigneeUserId?: unknown }).assigneeUserId).toBeNull();
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.assigneeUserId ?? null).toBeNull();
    expect(env.harness.logs.filter((l) => l.level === "error")).toEqual([]);
  });
});

describe("rejected write-back comments (#82)", () => {
  it("says why Jira rejected a request", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ errorMessages: ["Comment body is not valid!"], errors: { comment: "too long" } }), { status: 400 }));
    const client = new JiraClient(basicEndpoint("https://acme.atlassian.net", "a@b.c", "t"), fetch);
    const error = await client.addComment("10001", textToAdf("hi")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraError);
    expect((error as JiraError).message).toBe("Jira POST /rest/api/3/issue/10001/comment returned 400: Comment body is not valid!; comment: too long");
  });

  it("turns a rejected comment into a warning on that issue, without failing the job or retrying it every cycle", async () => {
    const env = await createEnv({ syncMode: "bidirectional" });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("scope")) });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.createComment(issue.id, "Feito.", COMPANY, { authorAgentId: "agent-dev" });
    env.fake.commentRejection = { errorMessages: ["You do not have permission to comment on this issue."] };

    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.transitionsApplied).toEqual([{ issueId: "10001", transitionId: "31" }]);
    env.clock.advance(10 * 60_000);
    await expect(env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule" })).resolves.not.toThrow();
    env.clock.advance(10 * 60_000);
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule" });

    const posts = env.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/comment"));
    expect(posts).toHaveLength(1);
    const warn = env.harness.logs.find((l) => l.message === "jira write-back comment rejected");
    expect(warn?.level).toBe("warn");
    expect(String(warn?.meta?.error)).toContain("You do not have permission to comment on this issue.");
    const health = await env.harness.getData<{ health: { lastError: unknown } }>("health", { companyId: COMPANY });
    expect(health.health.lastError).toBeNull();
    expect(env.harness.logs.filter((l) => l.level === "error")).toEqual([]);
  });

  it("records a rejected comment with the ADF format it was sent in, so a format fix can post it again (#112)", async () => {
    const env = await createEnv({ syncMode: "bidirectional" });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", description: doc(para("scope")) });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.createComment(issue.id, "Feito.", COMPANY, { authorAgentId: "agent-dev" });
    env.fake.commentRejection = { errorMessages: ["INVALID_INPUT"] };
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.postedComments("10001")).toHaveLength(0);

    const rows = await env.harness.ctx.entities.list({ entityType: LINK_ENTITY_TYPE, scopeKind: "company", scopeId: COMPANY, limit: 10, offset: 0 });
    const keys = rows.flatMap((r) => ((r.data as { outboundKeys?: string[] }).outboundKeys ?? []));
    const rejected = keys.filter((k) => k.includes("#rejected@"));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.endsWith(`#rejected@${ADF_COMMENT_FORMAT}`)).toBe(true);
    // The plain key (meaning "posted") is not recorded for a rejected comment.
    expect(keys).not.toContain(rejected[0]!.replace(/#rejected@\d+$/, ""));
  });

  it("does not fail the job for an issue that failed when the sync ran", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Good" });
    env.fake.addIssue({ id: "10002", key: "TMS-2", summary: "Bad" });
    const original = env.harness.ctx.issues.create.bind(env.harness.ctx.issues);
    vi.spyOn(env.harness.ctx.issues, "create").mockImplementation(async (input) => {
      if ((input as { title?: string }).title?.includes("Bad")) throw new Error("boom");
      return original(input);
    });
    env.clock.advance(10 * 60_000);
    await expect(env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule" })).resolves.not.toThrow();
    expect((await env.issues()).map((i) => i.title).some((t) => t.includes("Good"))).toBe(true);
    const warn = env.harness.logs.find((l) => l.message === "jira sync finished with issue errors");
    expect(warn).toMatchObject({ level: "warn", meta: { companyId: COMPANY, errors: 1 } });
    expect(String(warn?.meta?.lastError)).toContain("TMS-2");
  });
});

describe("comment body sanitizing (#82)", () => {
  it("drops control characters, keeps newlines and never sends an empty document", () => {
    expect(sanitizeCommentText("a\u0000b\r\nc\u0007")).toBe("ab\nc");
    expect(sanitizeCommentText(" \u0001 ")).toBe("(empty)");
    const empty = textToAdf("");
    expect(empty.content?.length).toBe(1);
    expect(adfPlainText(empty)).toContain("(empty)");
  });

  it("truncates a body over the Jira limit and keeps the footer with the sync marker", () => {
    const text = `${"x".repeat(50_000)}\n\nPaperclip issue PC-1\n[pc-jira-sync:abc]`;
    const clean = sanitizeCommentText(text);
    expect(clean.length).toBeLessThanOrEqual(ADF_COMMENT_MAX_CHARS);
    expect(clean).toContain("(truncated by Paperclip)");
    expect(clean.endsWith("[pc-jira-sync:abc]")).toBe(true);
  });
});
