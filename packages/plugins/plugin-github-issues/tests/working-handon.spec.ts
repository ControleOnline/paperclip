import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// #171: an agent starting work (in_progress) moves the issue to Working, but
// only forward along the configured columns: Deploy, Backlog or Blocked stay.
const COLUMNS = ["Ready", "Working", "Deploy HLG", "Deploy"];

async function started(column: string) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: COLUMNS,
    project: { number: 7, columns: COLUMNS },
    writeBack: { postBacklink: false, projectStatus: true, transitions: [{ paperclipStatus: "in_progress", column: "Working" }] },
  });
  env.fake.projectOptions = [...COLUMNS, "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task" });
  env.fake.setColumn(1, column);
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "in_progress" });
  return { env, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("hand-on moves the issue to Working (#171)", () => {
  it("moves a Ready issue to Working when the agent starts", async () => {
    const { env, item } = await started("Ready");
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
  });

  it("leaves an issue in a later column where it is", async () => {
    const { env } = await started("Deploy");
    expect(env.fake.columnMoves).toEqual([]);
  });
});
