import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// agents-brain-community#686 (ui-ppc#170 / CON-1748): the Developer released the
// checkout before swapping labels. The task was left todo with no owner while
// the card sat in Working with agent:developer, and no label event followed, so
// nothing re-routed it. The plugin now hands such a task to the label's agent.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function orphanedCard(options: { column: string; status: string; user?: boolean }) {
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
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:developer"] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  const owner = issue.assigneeAgentId;
  env.fake.setColumn(1, options.column);
  env.fake.touch(1, {});
  await env.sync();
  await env.updateIssue(issue.id, {
    status: options.status, assigneeAgentId: null, assigneeUserId: options.user ? "user-1" : null,
    executionRunId: null, checkoutRunId: null,
  });
  await env.sync();
  await env.sync();
  return { owner, after: (await env.issues())[0]! };
}

describe("an ownerless task on a stage-label Working card goes to the label's agent (#686)", () => {
  it("reassigns a todo task with no owner in Working", async () => {
    const { owner, after } = await orphanedCard({ column: "Working", status: "todo" });
    expect(owner).toBeTruthy();
    expect(after.assigneeAgentId).toBe(owner);
  });

  it("leaves a task a person owns", async () => {
    const { after } = await orphanedCard({ column: "Working", status: "todo", user: true });
    expect(after.assigneeAgentId).toBeNull();
  });

  it("leaves human columns (R10)", async () => {
    const { after } = await orphanedCard({ column: "In Review", status: "todo" });
    expect(after.assigneeAgentId).toBeNull();
  });
});
