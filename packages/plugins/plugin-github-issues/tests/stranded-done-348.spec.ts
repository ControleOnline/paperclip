import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// paperclip#348 (CON-1558): app-community#2155, #2158 and #2231 sat in Working
// with no stage label while their tasks were done (Design/UX finished and
// removed its label). Nothing ran them and they held 3 of 5 Working slots.
// The state alone (Working + default route + done) returns the task to todo,
// once per task, on any pass: no GitHub change is needed.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy", "Backlog", "Blocked", "Done"];

async function strandedInWorking() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: [] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-dev");
  await env.updateIssue(issue.id, { status: "done", executionRunId: null, checkoutRunId: null });
  env.wake.mockClear();
  return { env, issue };
}

describe("a done task stranded in Working returns to todo (paperclip#348)", () => {
  it("reopens it for the default agent on the next pass and wakes it once", async () => {
    const { env, issue } = await strandedInWorking();
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(env.wake.mock.calls.filter((c) => c[0] === issue.id)).toHaveLength(1);
  });

  it("does it only once per task: a second done round with no hand-off stays done", async () => {
    const { env, issue } = await strandedInWorking();
    await env.sync();
    await env.updateIssue(issue.id, { status: "done" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
  });

  it("leaves a done task whose card is in In Review", async () => {
    const { env } = await strandedInWorking();
    env.fake.setColumn(1, "In Review");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
  });
});
