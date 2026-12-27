import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { OWNER } from "./fake-github.js";

// paperclip#203 (#290): after DevOps hands a card to In Review (agent:devops
// removed, devops:done + devops:production added), the repository rule points
// at the CTO. In Review is a human column: routing must not reassign, comment
// or wake there, not even once the old owner's run ends.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy", "Backlog", "Blocked", "Done"];

async function routedToQa() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: {
      triageAgentId: "agent-triage",
      // agent-triage stands in for the CTO owning the repository.
      rules: [{ kind: "repository", match: `${OWNER}/app`, agentId: "agent-triage" }],
    },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:qa"] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-qa");
  return { env, issue };
}

const DEVOPS_DONE = ["agent:devops:done", "agent:devops:production"];

describe("routing leaves human/DevOps columns alone (paperclip#203, #290)", () => {
  it("does not reroute an In Review card with devops:done to the repository owner, during or after the run", async () => {
    const { env, issue } = await routedToQa();
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: "run-1" });
    env.wake.mockClear();
    env.fake.setColumn(1, "In Review");
    env.fake.touch(1, { labels: DEVOPS_DONE });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("routing"))).toBe(false);

    await env.updateIssue(issue.id, { status: "todo", executionRunId: null });
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("routing") || c.body.includes("route this issue"))).toBe(false);
    expect(env.wake.mock.calls.filter((call) => call[0] === issue.id)).toHaveLength(0);
  });

  it("holds the same route in Backlog, Blocked, Deploy, Deploy HLG and Done", async () => {
    for (const column of ["Backlog", "Blocked", "Deploy", "Deploy HLG", "Done"]) {
      const { env, issue } = await routedToQa();
      await env.updateIssue(issue.id, { status: "todo" });
      env.fake.setColumn(1, column);
      env.fake.touch(1, { labels: DEVOPS_DONE });
      await env.sync();
      expect((await env.issues())[0]!.assigneeAgentId, column).toBe("agent-qa");
    }
  });

  it("still applies the route in Working (control)", async () => {
    const { env, issue } = await routedToQa();
    await env.updateIssue(issue.id, { status: "todo" });
    env.fake.touch(1, { labels: DEVOPS_DONE });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-triage");
  });
});
