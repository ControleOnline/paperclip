import { describe, expect, it } from "vitest";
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
});
