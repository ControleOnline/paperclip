import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { OWNER } from "./fake-github.js";

// paperclip#203 (CON-1500): a label hand-off held back while a run was active
// changes nothing on GitHub when the run ends. The poll must not skip that
// link as unchanged (only the rotating reconcile would reach it, hours later),
// and an assignee that differs from the old routed owner (QA routed, Security
// assigned by the QA verdict, label now DevOps) is reconciled to the label.
// agent-triage stands in for Security, agent-dev for DevOps.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy", "Backlog", "Blocked", "Done"];

async function routedToQa() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: {
      triageAgentId: "agent-triage",
      // Product repository owned by the Developer (like api-* -> Developer). A
      // repository owned by another agent sends agent:developer back to that
      // owner instead (agents-brain-community#668, CON-1689).
      rules: [{ kind: "repository", match: `${OWNER}/app`, agentId: "agent-dev" }],
    },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:qa"] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-qa");
  // Only the poll may apply the hand-off: the reconcile read of issue 1 fails.
  const fetch = env.fake.fetch;
  env.fake.fetch = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && new URL(url).pathname.endsWith(`/repos/${OWNER}/app/issues/1`)) {
      return new Response(JSON.stringify({ message: "reconcile disabled in test" }), { status: 500 });
    }
    return fetch(url, init);
  };
  return { env, issue };
}

function wakesOf(env: Awaited<ReturnType<typeof createEnv>>, issueId: string) {
  return env.wake.mock.calls.filter((call) => call[0] === issueId);
}

describe("pending label hand-off on an unchanged GitHub issue (paperclip#203, CON-1500)", () => {
  it("hands off on the next poll after the run ends, with no GitHub change", async () => {
    const { env, issue } = await routedToQa();
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["agent:developer"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");

    env.wake.mockClear();
    await env.updateIssue(issue.id, { executionRunId: null });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("reconciles an assignee that differs from the old routed owner (routing QA, assignee Security, label DevOps, no run)", async () => {
    for (const status of ["in_progress", "todo"]) {
      const { env, issue } = await routedToQa();
      await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
      env.fake.touch(1, { labels: ["agent:developer"] });
      await env.sync();
      // QA's verdict handed the task to Security in Paperclip; Security's run ended.
      await env.updateIssue(issue.id, { assigneeAgentId: "agent-triage", status, executionRunId: null });
      env.wake.mockClear();
      await env.sync();
      const after = (await env.issues())[0]!;
      expect(after.assigneeAgentId, status).toBe("agent-dev");
      expect(wakesOf(env, issue.id), status).toHaveLength(1);
    }
  });

  it("keeps a person's task", async () => {
    const { env, issue } = await routedToQa();
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["agent:developer"] });
    await env.sync();
    await env.updateIssue(issue.id, { status: "todo", executionRunId: null, assigneeAgentId: null, assigneeUserId: "user-1" });
    await env.sync();
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeUserId).toBe("user-1");
    expect(after.assigneeAgentId).toBeNull();
  });

  it("keeps an owner's /paperclip assign against the label route", async () => {
    const { env, issue } = await routedToQa();
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.touch(1, { labels: ["agent:developer"] });
    await env.sync();
    // The run ends and the owner orders Manager while the label hand-off is held.
    await env.updateIssue(issue.id, { status: "todo", executionRunId: null });
    env.fake.addComment(1, "luiz", "/paperclip assign @manager");
    await env.sync();
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-triage");
  });

  it("leaves an In Review card alone after the run ends", async () => {
    const { env, issue } = await routedToQa();
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.fake.setColumn(1, "In Review");
    env.fake.touch(1, { labels: ["agent:developer"] });
    await env.sync();
    env.wake.mockClear();
    await env.updateIssue(issue.id, { status: "todo", executionRunId: null });
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
    expect(wakesOf(env, issue.id)).toHaveLength(0);
  });
});
