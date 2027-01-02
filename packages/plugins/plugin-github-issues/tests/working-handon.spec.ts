import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";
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

// A harness checkout moves the task to in_progress without an issue.updated
// event; the next poll projects it.
async function checkedOutSilently(column: string, event?: "issue.checked_out") {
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
  env.clock.advance(60_000);
  await env.harness.ctx.issues.update(issue.id, { status: "in_progress" } as never, COMPANY);
  if (event) await env.harness.emit(event, {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
  return { env, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
}

describe("hand-on without issue.updated (checkout)", () => {
  it("moves to Working on issue.checked_out", async () => {
    const { env, item } = await checkedOutSilently("Ready", "issue.checked_out");
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
  });

  it("moves to Working on the next poll when no event came", async () => {
    const { env, item } = await checkedOutSilently("Ready");
    expect(env.fake.columnMoves).toEqual([]);
    await env.sync();
    expect(env.fake.columnMoves).toEqual([{ itemId: item, optionId: "opt-Working" }]);
    await env.sync();
    expect(env.fake.columnMoves).toHaveLength(1);
  });

  it("leaves a Deploy issue where it is on the next poll", async () => {
    const { env } = await checkedOutSilently("Deploy");
    await env.sync();
    expect(env.fake.columnMoves).toEqual([]);
  });
});
