import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// A task in a status where a person works, with a human assignee, belongs to
// that person: the orchestrator never imports, wakes or keeps working on it.
const BOARD = {
  runMode: "symphony_compatible",
  project: { number: 7, columns: ["Ready", "Working", "Deploy"] },
  openStatuses: ["Ready"],
  agentLogins: ["robot-user"],
  routing: {
    triageAgentId: "agent-triage",
    deliveryAgent: "Developer",
    labelsWake: true,
    rules: [{ kind: "label", match: "dev", agentId: "agent-dev" }],
  },
};

describe("human Working is never captured", () => {
  it("does not import a Working task with a human assignee, even with a waking label", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Human task", labels: ["paperclip", "dev"], assignees: ["leandro"] });
    env.fake.setColumn(1, "Working");
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("still imports a Working task assigned only to an agent login or a bot", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Agent task", labels: ["paperclip", "dev"], assignees: ["robot-user"] });
    env.fake.setColumn(1, "Working");
    env.fake.addIssue({ number: 2, title: "Bot task", labels: ["paperclip", "dev"], assignees: ["helper[bot]"] });
    env.fake.setColumn(2, "Working");
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });

  it("imports a Ready task with a human assignee through the normal queue", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Ready task", labels: ["paperclip"], assignees: ["leandro"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
  });

  it("releases a linked task when a person takes it, and resumes when it is handed back", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["paperclip"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });

    env.wake.mockClear();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { assignees: ["leandro"] });
    env.fake.setColumn(1, "Working");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("backlog");
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("responsável humano (@leandro)"))).toHaveLength(1);
    expect(env.wake).not.toHaveBeenCalled();

    // A second pass and a new comment do not wake or reopen it.
    env.clock.advance(3_600_000);
    env.fake.touch(1, { title: "Feature v2" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("backlog");
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("responsável humano"))).toHaveLength(1);
    expect(env.wake).not.toHaveBeenCalled();

    // Handed back: the agent login takes it again and the task returns to Ready.
    env.clock.advance(3_600_000);
    env.fake.touch(1, { assignees: ["robot-user"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
  });
});
