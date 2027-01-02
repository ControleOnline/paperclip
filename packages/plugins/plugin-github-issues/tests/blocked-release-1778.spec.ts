import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// CON-1778 (ui-ppc#144 / CON-1610): the agent blocked its task, so the App put
// the card in Blocked. A person answered on GitHub and the task went back to
// todo, but the card stayed in Blocked. dispatchQueued never wakes a card in a
// human column, so the Developer never got the task and only a person dragging
// the card freed it. A Blocked the App itself set now goes back to Ready once
// the agent task is no longer blocked. A Blocked a person set is R10: untouched.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function blockedCard(options: { setter: { login: string; bot: boolean } | null; status: string; column?: string; unassigned?: boolean; labels?: string[] }) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
    writeBack: {
      postBacklink: false, projectStatus: true, allowPaperclipClosure: false,
      transitions: [{ paperclipStatus: "in_progress", column: "Working" }],
    },
  });
  env.fake.projectOptions = [...COLUMNS, "Done", "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: options.labels ?? ["agent:developer"] });
  env.fake.setColumn(1, "Ready");
  await env.sync();
  const issue = (await env.issues())[0]!;
  const node = env.fake.byNumber(REPO, 1).node_id;
  env.fake.setColumn(1, options.column ?? "Blocked");
  if (options.setter) env.fake.statusSetters.set(node, options.setter);
  await env.updateIssue(issue.id, { status: options.status, executionRunId: null, checkoutRunId: null, ...(options.unassigned ? { assigneeAgentId: null } : {}) });
  env.fake.touch(1, {});
  await env.sync();
  await env.sync();
  return { env, item: `item-${node}` };
}

describe("a Blocked the App set is released once the agent task is unblocked (CON-1778)", () => {
  it("moves the card from Blocked to Ready when the App set Blocked and the task is todo", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "todo" });
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves a Blocked a person set (R10)", async () => {
    const { env, item } = await blockedCard({ setter: { login: "luizkim", bot: false }, status: "todo" });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves a Blocked set by GitHub's built-in project workflows", async () => {
    const { env, item } = await blockedCard({ setter: { login: "github-project-automation", bot: true }, status: "todo" });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves the card while the task is still blocked", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "blocked" });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("never touches Backlog, whoever set it", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "todo", column: "Backlog" });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("releases an unassigned todo task that still carries a stage label (CON-1636)", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "todo", unassigned: true });
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves an unassigned task with no stage label", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "todo", unassigned: true, labels: ["agent:developer:done"] });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });
  it("releases a task that left blocked for in_review (abc#732, CON-1567)", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "in_review" });
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves an in_review task in a frozen RC (rc/* label) in Blocked", async () => {
    const { env, item } = await blockedCard({ setter: { login: "cto-controle-online", bot: true }, status: "in_review", labels: ["agent:devops", "rc/1.0.1-rc.1"] });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });
});
