import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// paperclip#348: DevOps marking the task done after homologation must leave a
// frozen-RC issue (open, rc/* label, no agent:devops:production) in In Review,
// not move it to Done.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function finished(labels: string[]) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: COLUMNS,
    project: { number: 7, columns: COLUMNS },
    writeBack: {
      postBacklink: false, projectStatus: true, allowPaperclipClosure: false,
      transitions: [{ paperclipStatus: "in_progress", column: "Working" }, { paperclipStatus: "done", column: "Done" }],
    },
  });
  env.fake.projectOptions = [...COLUMNS, "Done", "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "done" });
  return { env, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("done in a frozen RC projects to In Review (#348)", () => {
  it("moves a homologated RC issue to In Review", async () => {
    const { env, item } = await finished(["agent:qa:accepted", "agent:security:accepted", "rc/1.10.312-rc.1"]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-In Review" });
  });

  it("still moves a published issue to Done", async () => {
    const { env, item } = await finished(["rc/1.10.312-rc.1", "agent:devops:production"]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-Done" });
  });

  it("still moves an issue without RC to Done", async () => {
    const { env, item } = await finished(["agent:qa:accepted"]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-Done" });
  });
});
