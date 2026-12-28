import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// agents-brain-community#591 (CON-1647): an agent marks its task blocked
// (external wait) and the plugin moves the card to Blocked. The agent then
// ends the wait itself with a stage-label hand-off. Blocked was skipped by
// routing as a human column, so the next agent never got the task
// (ui-login#85: Developer -> agent:qa; api-community#921: Security ->
// agent:devops, both stuck in Blocked on 27/12/2026). A Blocked a person set
// stays untouched.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy"];
const OPTIONS = [...COLUMNS, "Backlog", "Blocked", "Done"].map((name) => ({ id: `opt-${name}`, name }));

async function developerWorking() {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: {
      triageAgentId: "agent-triage",
      rules: [
        { kind: "label", match: "agent:developer", agentId: "agent-dev" },
        { kind: "label", match: "agent:qa", agentId: "agent-qa" },
      ],
    },
    writeBack: {
      postBacklink: false,
      projectStatus: true,
      transitions: [
        { paperclipStatus: "in_progress", column: "Working", fromColumns: ["Ready"] },
        { paperclipStatus: "blocked", column: "Blocked", fromColumns: ["Ready", "Working", "Deploy HLG"] },
      ],
    },
  });
  env.fake.projectOptions = OPTIONS;
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:developer"] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-dev");
  return { env, issue };
}

const column = (env: Awaited<ReturnType<typeof createEnv>>) => env.fake.columns.get(env.fake.byNumber(REPO, 1).node_id);
const wakesOf = (env: Awaited<ReturnType<typeof createEnv>>, issueId: string) => env.wake.mock.calls.filter((call) => call[0] === issueId);

describe("agent-blocked card follows a stage-label hand-off (agents-brain-community#591, CON-1647)", () => {
  it("hands the task to the label's agent and returns the card to Ready", async () => {
    const { env, issue } = await developerWorking();
    await env.updateIssue(issue.id, { status: "blocked" });
    await env.sync();
    expect(column(env)).toBe("Blocked");

    env.wake.mockClear();
    env.fake.touch(1, { labels: ["agent:qa", "agent:developer:done"] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
    expect(column(env)).toBe("Ready");
    expect(wakesOf(env, issue.id).length).toBeGreaterThan(0);
    expect((await env.comments(issue.id)).some((c) => c.body.includes("#591"))).toBe(true);
  });

  it("also hands off a task the agent left done or in progress without a run", async () => {
    for (const status of ["done", "in_progress"]) {
      const { env, issue } = await developerWorking();
      await env.updateIssue(issue.id, { status: "blocked" });
      await env.sync();
      await env.updateIssue(issue.id, { status });
      env.fake.touch(1, { labels: ["agent:qa"] });
      await env.sync();
      const after = (await env.issues())[0]!;
      expect(after.assigneeAgentId, status).toBe("agent-qa");
      expect(after.status, status).toBe("todo");
    }
  });

  it("keeps an agent-blocked card in Blocked while the label still names its agent", async () => {
    const { env, issue } = await developerWorking();
    await env.updateIssue(issue.id, { status: "blocked" });
    await env.sync();
    env.fake.touch(1, { labels: ["agent:developer", "p1"] });
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("blocked");
    expect(column(env)).toBe("Blocked");
  });

  it("never touches a card a person moved to Blocked", async () => {
    const { env, issue } = await developerWorking();
    await env.updateIssue(issue.id, { status: "todo" });
    env.fake.setColumn(1, "Blocked");
    await env.sync();
    env.fake.touch(1, { labels: ["agent:qa"] });
    await env.sync();
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(column(env)).toBe("Blocked");
  });

  it("forgets the agent's block once the card left Blocked, so a later human Blocked is kept", async () => {
    const { env, issue } = await developerWorking();
    await env.updateIssue(issue.id, { status: "blocked" });
    await env.sync();
    // The owner resolved the wait and moved the card back to Ready.
    env.fake.setColumn(1, "Ready");
    await env.sync();
    // Later a person parks it in Blocked and a label changes.
    env.fake.setColumn(1, "Blocked");
    await env.sync();
    env.fake.touch(1, { labels: ["agent:qa"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");
    expect(column(env)).toBe("Blocked");
  });
});
