import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { OWNER } from "./fake-github.js";

// paperclip#348 rule: gates complete in Working route to DevOps on every pass
// until the state changes. A stored decision already naming DevOps (the label
// event was consumed) must not leave the task stranded with another agent.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy", "Backlog", "Blocked", "Done"];
const GATES = ["agent:design-ux:design-nao-aplicavel", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted"];
const DEVOPS = { id: "agent-devops", name: "DevOps", urlKey: "devops", role: "devops", status: "idle" };

async function gatesComplete() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", rules: [{ kind: "repository", match: `${OWNER}/app`, agentId: "agent-dev" }] },
  }, [DEVOPS]);
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: GATES });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-devops");
  return { env, issue };
}

describe("gates complete always reach DevOps (paperclip#348)", () => {
  for (const status of ["in_review", "todo", "in_progress"]) {
    it(`takes the task back from another agent left in ${status} with no run`, async () => {
      const { env, issue } = await gatesComplete();
      // Another agent took the task in Paperclip after the decision was stored.
      await env.updateIssue(issue.id, { assigneeAgentId: "agent-qa", status, executionRunId: null });
      env.wake.mockClear();
      await env.sync();
      const after = (await env.issues())[0]!;
      expect(after.assigneeAgentId).toBe("agent-devops");
      expect(["todo", "in_progress"]).toContain(after.status);
    });
  }

  it("leaves a task whose run is still live", async () => {
    const { env, issue } = await gatesComplete();
    await env.updateIssue(issue.id, { assigneeAgentId: "agent-qa", status: "in_progress", executionRunId: "run-1" });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });

  it("leaves a person's task and a blocked task", async () => {
    const { env, issue } = await gatesComplete();
    await env.updateIssue(issue.id, { assigneeAgentId: "agent-qa", status: "blocked" });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });

  it("never reroutes a card in In Review", async () => {
    const { env, issue } = await gatesComplete();
    env.fake.setColumn(1, "In Review");
    await env.updateIssue(issue.id, { assigneeAgentId: "agent-qa", status: "in_review" });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });
});
