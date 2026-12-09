import { describe, expect, it, vi } from "vitest";
import { STATUSES } from "./fake-jira.js";
import { COMPANY, createEnv } from "./env.js";

describe("issue link and status routing (#69)", () => {
  it("fills the issue external link with the Jira task on import and backfills older issues", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.externalUrl).toBe("https://example.atlassian.net/browse/TMS-1");
    await env.harness.ctx.issues.update(issue.id, { externalUrl: null }, COMPANY);
    env.fake.touch("10001", { summary: "Task (edited)" });
    await env.sync();
    expect((await env.issues())[0]!.externalUrl).toBe("https://example.atlassian.net/browse/TMS-1");
  });

  it("hands the task to the agent of the new Jira status (review to the developer, ready for production to devops)", async () => {
    const env = await createEnv({
      routing: {
        triageAgentId: "agent-triage",
        rules: [
          { kind: "state_lane", match: STATUSES.selected.id, agentId: "agent-qa" },
          { kind: "state_lane", match: "Review", agentId: "agent-dev" },
          { kind: "state_lane", match: "Testing", agentId: "agent-triage" },
        ],
      },
    });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-qa");
    await env.updateIssue(issue.id, { status: "in_review" });

    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");

    env.fake.setStatus("10001", STATUSES.testing);
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-triage");
  });

  it("keeps an assignee Paperclip set when a sync leaves the routing decision unchanged (#92)", async () => {
    const env = await createEnv({
      routing: {
        triageAgentId: "agent-triage",
        rules: [
          { kind: "state_lane", match: STATUSES.selected.id, agentId: "agent-qa" },
          { kind: "state_lane", match: "Review", agentId: "agent-dev" },
        ],
      },
    });
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-qa");
    // Paperclip hands the task to another agent (escalation, verdict, hand-off).
    await env.updateIssue(issue.id, { assigneeAgentId: "agent-triage" });

    // Jira changes something the rules read, but the decision stays the same.
    env.fake.touch("10001", { labels: ["urgent"] });
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-triage");

    // A real move to another lane still routes.
    env.fake.setStatus("10001", STATUSES.review);
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");
  });
});

describe("external link backfill (#69)", () => {
  it("links every issue imported before the field, finished ones included, once and without Jira calls", async () => {
    const env = await createEnv();
    for (const n of [1, 2, 3]) env.fake.addIssue({ id: `1000${n}`, key: `TMS-${n}`, summary: `Task ${n}` });
    await env.sync();
    const imported = await env.issues();
    // An issue the connector imported long ago, whose link record is gone.
    const orphan = await env.harness.ctx.issues.create({
      companyId: COMPANY, title: "[TMS-9] Old task", status: "done",
      originKind: imported[0]!.originKind as never, originId: "jira:example.atlassian.net:10009",
    });
    // As before #69: no links, and the backfill never ran.
    await env.harness.ctx.issues.update(imported[0]!.id, { status: "done", externalUrl: null }, COMPANY);
    await env.harness.ctx.issues.update(imported[1]!.id, { status: "cancelled", externalUrl: null }, COMPANY);
    await env.harness.ctx.issues.update(imported[2]!.id, { externalUrl: null }, COMPANY);
    await env.harness.ctx.state.delete({ scopeKind: "company", scopeId: COMPANY, namespace: "jira", stateKey: "external-url-backfill:v1:example.atlassian.net" });
    const resolve = vi.spyOn(env.harness.ctx.secrets, "resolve");
    const update = vi.spyOn(env.harness.ctx.issues, "update");
    const jiraCallsBefore = env.fake.requests.length;

    await env.sync();
    const byId = new Map((await env.issues()).map((i) => [i.id, i]));
    for (const [n, issue] of imported.entries()) {
      expect(byId.get(issue.id)!.externalUrl).toBe(`https://example.atlassian.net/browse/TMS-${n + 1}`);
    }
    expect(byId.get(imported[0]!.id)!.status).toBe("done");
    expect(byId.get(orphan.id)!.externalUrl).toBe("https://example.atlassian.net/browse/TMS-9");
    expect(resolve).toHaveBeenCalledTimes(1);
    const backfillUpdates = update.mock.calls.filter(([, patch]) => "externalUrl" in (patch as object)).length;
    expect(backfillUpdates).toBe(4);
    // The backfill reads the link store, not Jira: only the poll's own search runs.
    expect(env.fake.requests.slice(jiraCallsBefore).filter((r) => /\/issue\/\d+$/.test(r.url))).toHaveLength(0);

    update.mockClear();
    await env.sync();
    expect(update.mock.calls.filter(([, patch]) => "externalUrl" in (patch as object))).toHaveLength(0);
  });
});
