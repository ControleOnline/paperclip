import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// agents-brain-community#695 (app-community#1460 / CON-1283): the issue was
// reopened, so the `reopened` state rule routes it ahead of its stage label.
// The QA-rejection follow-up was released todo with no owner while the card
// sat in Working, and #686 only covered label routes, so nobody took it.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function reopenedOrphan(column: string) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: {
      triageAgentId: "agent-triage", deliveryAgent: "Developer",
      rules: [{ kind: "state", match: "reopened", agentId: "agent-dev" }],
    },
    writeBack: {
      postBacklink: false, projectStatus: true, allowPaperclipClosure: false,
      transitions: [{ paperclipStatus: "in_progress", column: "Working" }],
    },
  });
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:developer", "agent:qa:rejected"] });
  env.fake.setColumn(1, "Working");
  env.fake.touch(1, { state: "open", state_reason: "reopened" });
  await env.sync();
  const issue = (await env.issues())[0]!;
  env.fake.setColumn(1, column);
  env.fake.touch(1, {});
  await env.sync();
  await env.updateIssue(issue.id, {
    status: "todo", assigneeAgentId: null, assigneeUserId: null, executionRunId: null, checkoutRunId: null,
  });
  await env.sync();
  await env.sync();
  return (await env.issues()).find((i) => i.id === issue.id)!;
}

describe("an ownerless task on a reopened Working card goes to the reopened fixer (#695)", () => {
  it("reassigns the todo task with no owner in Working", async () => {
    const after = await reopenedOrphan("Working");
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(after.status).toBe("todo");
  });

  it("leaves human columns (R10)", async () => {
    const after = await reopenedOrphan("In Review");
    expect(after.assigneeAgentId).toBeNull();
  });
});
