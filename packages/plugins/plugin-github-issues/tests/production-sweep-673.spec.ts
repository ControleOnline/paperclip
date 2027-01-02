import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// agents-brain-community#673 (R12): api-platform-integration#586 sat open in
// Ready with agent:devops:production and a finished task. The machine logged
// "productionToDone" on every pass in enforce mode but nothing applied it.
// The pass now applies the move, like the other board-machine sweeps.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function publishedIn(column: string, status: string) {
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
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:developer"] });
  env.fake.setColumn(1, column);
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status, executionRunId: null, checkoutRunId: null });
  await env.sync();
  // The stage label stays (like agent:technical-documenter on #586), so the
  // route does not change and the finished task is not reopened.
  env.fake.touch(1, { labels: ["agent:developer", "agent:devops:production", "agent:devops:done"] });
  await env.sync();
  await env.sync();
  return { env, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("R12 production to Done is applied on an open card (agents-brain-community#673)", () => {
  it("moves an open Ready card with agent:devops:production and a finished task to Done", async () => {
    const { env, item } = await publishedIn("Ready", "done");
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Done" });
  });

  it("leaves a card whose task is still live", async () => {
    const { env, item } = await publishedIn("Ready", "todo");
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Done" });
  });
});
