import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// paperclip#348 R17 moved a card parked in_review on a future monitor from
// Working to Ready (sweep + in_review hand-off). paperclip#414 (app-community
// #2393, 2026-12-29 22:02Z: QA in_review waiting for Native Build Checks, the
// card went Working -> Ready): the owner's rule is zero Working -> Ready. A
// stage task waiting on its monitor keeps the card in Working.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function parkedInWorking(monitorNextCheckAt: string | null) {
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
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "in_review", executionRunId: null, checkoutRunId: null, monitorNextCheckAt });
  await env.sync();
  await env.sync();
  return { env, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("R17 stage task waiting in_review stays in Working (paperclip#414)", () => {
  it("never moves a card waiting on a future monitor (CI) from Working to Ready", async () => {
    const future = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
    const { env, item } = await parkedInWorking(future);
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves an in_review card with no monitor in Working (R05)", async () => {
    const { env, item } = await parkedInWorking(null);
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });
});
