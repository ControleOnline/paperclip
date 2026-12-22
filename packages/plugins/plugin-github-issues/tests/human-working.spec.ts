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

  // #190 acceptance: regression for every path that could still capture it.
  async function humanOwned() {
    const env = await createEnv({ ...BOARD, reopenOnExternalComment: true, wakeOnExternalComment: true });
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["paperclip"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });
    env.clock.advance(3_600_000);
    env.fake.touch(1, { assignees: ["leandro"] });
    env.fake.setColumn(1, "Working");
    await env.sync();
    env.wake.mockClear();
    return { env, issueId: issue.id };
  }

  it("a webhook racing the poll does not import a Working task with a human assignee", async () => {
    const env = await createEnv(BOARD);
    const gh = env.fake.addIssue({ number: 1, title: "Human task", labels: ["paperclip", "dev"], assignees: ["leandro"] });
    env.fake.setColumn(1, "Working");
    const issueEvent = JSON.stringify({ action: "labeled", issue: gh, repository: { name: "app", owner: { login: "acme" } }, organization: { login: "acme" } });
    const itemEvent = JSON.stringify({ action: "edited", projects_v2_item: { content_node_id: gh.node_id, content_type: "Issue" }, organization: { login: "acme" } });
    await Promise.all([
      env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "issues" }, rawBody: issueEvent, requestId: "w1" }),
      env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "projects_v2_item" }, rawBody: itemEvent, requestId: "w2" }),
      env.sync(),
    ]);
    expect(await env.issues()).toHaveLength(0);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("a new comment, a waking label or a reopen does not wake a human-owned task", async () => {
    const { env, issueId } = await humanOwned();
    env.clock.advance(3_600_000);
    env.fake.addComment(1, "someone", "Any news?");
    env.fake.touch(1, { labels: ["paperclip", "dev", "agent:qa"] });
    await env.sync();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { state: "closed" });
    await env.sync();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { state: "open" });
    await env.sync();
    const issue = (await env.issues()).find((i) => i.id === issueId)!;
    expect(issue.status).toBe("backlog");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("does not reopen a finished task when a person works on it and comments", async () => {
    const env = await createEnv({ ...BOARD, reopenOnExternalComment: true });
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["paperclip"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.wake.mockClear();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { assignees: ["leandro"] });
    env.fake.setColumn(1, "Working");
    env.fake.addComment(1, "leandro", "Taking this one.");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("an explicit transfer to an agent login inside Working resumes the task", async () => {
    const { env, issueId } = await humanOwned();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { assignees: ["robot-user"] });
    await env.sync();
    const issue = (await env.issues()).find((i) => i.id === issueId)!;
    expect(issue.status).toBe("todo");
    expect(env.wake).toHaveBeenCalledTimes(1);
    const audit = (await env.comments(issueId)).filter((c) => c.body.includes("Transferência registrada: @leandro devolveu"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.body).toContain("@robot-user");

    // The handback is recorded once; later passes behave like any agent task.
    env.clock.advance(3_600_000);
    env.fake.touch(1, { title: "Feature v3" });
    await env.sync();
    expect((await env.comments(issueId)).filter((c) => c.body.includes("Transferência registrada"))).toHaveLength(1);
  });

  it("any human among several assignees keeps the task with the person", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Pair task", labels: ["paperclip", "dev"], assignees: ["robot-user", "LEANDRO"] });
    env.fake.setColumn(1, "Working");
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
  });

  it("the orchestrator's own move to Working is not a person taking the task", async () => {
    const COLUMNS = ["Ready", "Working", "Deploy"];
    const env = await createEnv({
      ...BOARD,
      syncMode: "bidirectional",
      project: { number: 7, columns: COLUMNS },
      writeBack: { postBacklink: false, projectStatus: true, transitions: [{ paperclipStatus: "in_progress", column: "Working" }] },
    });
    env.fake.projectOptions = [...COLUMNS, "Backlog"].map((name) => ({ id: `opt-${name}`, name }));
    env.fake.addIssue({ number: 1, title: "Ready task", labels: ["paperclip"], assignees: ["leandro"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.columnMoves.map((m) => m.optionId)).toEqual(["opt-Working"]);

    // The hand-on lands in GitHub; later passes keep the task with the agent.
    env.clock.advance(3_600_000);
    env.fake.setColumn(1, "Working");
    await env.sync();
    env.clock.advance(3_600_000);
    env.fake.touch(1, { title: "Ready task v2" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_progress");

    // A person assigned after the hand-on takes it.
    env.clock.advance(3_600_000);
    env.fake.touch(1, { assignees: ["leandro", "alemac"] });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("backlog");
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("responsável humano (@alemac)"))).toHaveLength(1);
  });

  // QA rejection of #240: the humans known at the hand-on are the ones seen
  // before the move, not the ones the next poll finds.
  const HANDON = {
    ...BOARD,
    syncMode: "bidirectional",
    writeBack: { postBacklink: false, projectStatus: true, transitions: [{ paperclipStatus: "in_progress", column: "Working" }] },
  };

  it("a person assigned between the orchestrator's move to Working and the next poll takes the task", async () => {
    const env = await createEnv(HANDON);
    env.fake.projectOptions = ["Ready", "Working", "Deploy"].map((name) => ({ id: `opt-${name}`, name }));
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["paperclip"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.columnMoves.map((m) => m.optionId)).toEqual(["opt-Working"]);

    env.wake.mockClear();
    env.clock.advance(3_600_000);
    env.fake.setColumn(1, "Working");
    env.fake.touch(1, { assignees: ["leandro"] });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("backlog");
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("responsável humano (@leandro)"))).toHaveLength(1);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("the same race without write-back also releases the task", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature", labels: ["paperclip"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress" });
    env.clock.advance(3_600_000);
    env.fake.setColumn(1, "Working");
    env.fake.touch(1, { assignees: ["leandro"] });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("backlog");
  });

  it("moving the card out of Working counts as an explicit handback and says so", async () => {
    const { env, issueId } = await humanOwned();
    env.clock.advance(3_600_000);
    env.fake.setColumn(1, "Deploy");
    await env.sync();
    const audit = (await env.comments(issueId)).filter((c) => c.body.includes("Transferência registrada: @leandro devolveu"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.body).toContain("o card foi movido para **Deploy**, fora das colunas de trabalho humano");
  });
});
