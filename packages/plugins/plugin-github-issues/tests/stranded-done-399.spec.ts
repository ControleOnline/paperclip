import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// paperclip#399 / R12 (CON-1818): only production lands in Done. On 2026-12-29
// 03:33Z, 12 issues were closed as not planned and reopened 25 minutes later.
// GitHub's built-in "Item closed" workflow moved their cards to Done and the
// reopen did not move them back. Nothing routes in Done, so QA and DevOps never
// got them (~16 h). An open card in Done, without agent:devops:production, whose
// Done the built-in workflow set goes back to the column it came from (Working
// comes back as Ready: admission and the R08 ceiling decide). A Done a person
// set is R10: untouched.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function strandedDone(options: { previous: string | null; actor: string; labels?: string[]}) {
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
  env.fake.addIssue({ number: 1, title: "Task", labels: options.labels ?? ["agent:qa", "agent:developer:done"] });
  env.fake.setColumn(1, "Ready");
  await env.sync();
  const node = env.fake.byNumber(REPO, 1).node_id;
  env.fake.setColumn(1, "Done");
  env.fake.statusHistory.set(node, { previous: options.previous, status: "Done", actor: options.actor });
  env.fake.touch(1, {});
  env.fake.columnMoves.length = 0;
  await env.sync();
  await env.sync();
  return { env, item: `item-${node}` };
}

describe("an open card the built-in workflow left in Done goes back (paperclip#399, R12)", () => {
  it("returns a card that came from Working to Ready", async () => {
    const { env, item } = await strandedDone({ previous: "Working", actor: "github-project-automation" });
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("returns a card that came from Ready to Ready", async () => {
    const { env, item } = await strandedDone({ previous: "Ready", actor: "github-project-automation" });
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("returns a card that came from Backlog to Backlog, not into the flow (R10)", async () => {
    const { env, item } = await strandedDone({ previous: "Backlog", actor: "github-project-automation" });
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Backlog" });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Ready" });
  });

  it("leaves a Done a person set (R10)", async () => {
    const { env, item } = await strandedDone({ previous: "Working", actor: "luizkim" });
    expect(env.fake.columnMoves.filter((m) => m.itemId === item)).toEqual([]);
  });

  it("leaves a card published to production in Done", async () => {
    const { env, item } = await strandedDone({ previous: "Working", actor: "github-project-automation", labels: ["agent:technical-documenter", "agent:devops:production"] });
    expect(env.fake.columnMoves.filter((m) => m.itemId === item)).toEqual([]);
  });

  it("also returns a card with no Paperclip task (11 of the 12 had none)", async () => {
    const env = await createEnv({
      syncMode: "bidirectional",
      labels: [],
      runMode: "symphony_compatible",
      openStatuses: ["Ready", "Working"],
      project: { number: 7, columns: COLUMNS },
      routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
      writeBack: { postBacklink: false, projectStatus: true, allowPaperclipClosure: false, transitions: [] },
    });
    env.fake.projectOptions = [...COLUMNS, "Done", "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
    env.fake.addIssue({ number: 2, title: "Never imported", labels: [] });
    env.fake.setColumn(2, "Done");
    const node = env.fake.byNumber(REPO, 2).node_id;
    env.fake.statusHistory.set(node, { previous: "Ready", status: "Done", actor: "github-project-automation" });
    await env.sync();
    expect(env.fake.columnMoves).toContainEqual({ itemId: `item-${node}`, optionId: "opt-Ready" });
    // Back in Ready (an open status), the next poll imports it: the card rejoins the flow.
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
  });

  // CON-1866: ui-tasks#12, ui-crm#159, ui-support#15 and app-community#2407
  // (no Paperclip task, assigned to a person, agent:qa) sat in Done for 2 days.
  async function personCardInDone(labels: string[], previous: string) {
    const env = await createEnv({
      syncMode: "bidirectional",
      labels: [],
      runMode: "symphony_compatible",
      openStatuses: ["Ready", "Working"],
      project: { number: 7, columns: COLUMNS },
      routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
      writeBack: { postBacklink: false, projectStatus: true, allowPaperclipClosure: false, transitions: [] },
    });
    env.fake.projectOptions = [...COLUMNS, "Done", "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
    env.fake.addIssue({ number: 3, title: "Person delivery", labels, assignees: ["GitLeandroHub"] });
    env.fake.setColumn(3, "Done");
    const node = env.fake.byNumber(REPO, 3).node_id;
    env.fake.statusHistory.set(node, { previous, status: "Done", actor: "github-project-automation" });
    await env.sync();
    return { env, item: `item-${node}` };
  }

  // paperclip#421 (CON-1558): an ungated card never goes back to In Review; it
  // waits in Ready for the gate review (R18), where admission assigns the stage.
  it("returns a person's card whose stage is a gate review to Ready, not In Review (CON-1866, R18)", async () => {
    const { env, item } = await personCardInDone(["agent:qa"], "In Review");
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Ready" });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-In Review" });
  });

  it("leaves a person's card whose stage is not a gate review (R04)", async () => {
    const { env, item } = await personCardInDone(["agent:developer"], "Working");
    expect(env.fake.columnMoves.filter((m) => m.itemId === item)).toEqual([]);
  });

  it("leaves a card whose origin is unknown", async () => {
    const { env, item } = await strandedDone({ previous: null, actor: "github-project-automation" });
    expect(env.fake.columnMoves.filter((m) => m.itemId === item)).toEqual([]);
  });
});
