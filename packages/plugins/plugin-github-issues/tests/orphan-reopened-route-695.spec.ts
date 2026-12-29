import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// agents-brain-community#695 (app-community#1460 / CON-1283): the issue was
// reopened, so the `reopened` state rule routes it ahead of its stage label.
// The QA-rejection follow-up was released todo with no owner while the card
// sat in Working, and #686 only covered label routes, so nobody took it.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function reopenedOrphan(column: string, labels = ["agent:developer", "agent:qa:rejected"]) {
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
  env.fake.addIssue({ number: 1, title: "Task", labels });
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

  // ui-ppc#144 / CON-1610: reopened, then the Developer delivered again and
  // handed it to QA. The reopened fixer must not take the round back.
  it("does not hand a delivered reopened round back to the Developer", async () => {
    const after = await reopenedOrphan("Working", ["agent:qa", "agent:developer:done"]);
    expect(after.assigneeAgentId).not.toBe("agent-dev");
  });

  // paperclip#348 (CON-1558, 29/12 14:34): the delivered reopened round must
  // reach the stage label's agent, or the Working slot stays with nobody.
  it("hands a delivered reopened round to the stage label's agent", async () => {
    const after = await reopenedOrphan("Working", ["agent:qa", "agent:developer:done"]);
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
  });

  it("a QA rejection on a reopened issue still goes back to the fixer", async () => {
    const after = await reopenedOrphan("Working", ["agent:developer", "agent:developer:done", "agent:qa:rejected"]);
    expect(after.assigneeAgentId).toBe("agent-dev");
  });
});
