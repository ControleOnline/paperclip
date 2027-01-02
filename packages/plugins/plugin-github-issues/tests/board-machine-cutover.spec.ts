import { describe, expect, it } from "vitest";
import { BOARD_COLUMNS, itemKey, machineColumnFor, occupancy, withColumn } from "../src/board-machine.js";
import { parseConfig } from "../src/config.js";
import { board, cfg, GATES, item, task, UI_REPO } from "./board-machine-fixtures.js";

// paperclip#348 cut-over: the machine is the authority for the column of a
// hand-on/hand-off and for the Working ceiling. These pin the decisions the
// shadow log showed the old sync getting wrong.
const { working, ready, inReview, done } = BOARD_COLUMNS;
const key = (n: number, repository = "ControleOnline/api-platform-common") => itemKey({ repository, number: n });

describe("board-machine cut-over (paperclip#348)", () => {
  it("R07: DevOps finishing with the issue open goes to In Review, never Done (app#1460, app#2313)", () => {
    const state = board([item(1, { column: working, labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) })]);
    const verdict = machineColumnFor(state, key(1), { column: working, task: task({ status: "done", assigneeRole: "devops", activeRun: false }) }, cfg());
    expect(verdict?.column).toBe(inReview);
    expect(verdict?.ruleIds).toContain("R07-gates-complete-wake-devops-handoff-in-review");
  });

  it("R12: production published moves to Done", () => {
    const labels = [...GATES, "agent:devops:production"];
    const state = board([item(2, { column: working, labels, task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) })]);
    expect(machineColumnFor(state, key(2), { column: working, task: task({ status: "done", assigneeRole: "devops" }) }, cfg())?.column).toBe(done);
  });

  it("R04: a worker's real start hands the Ready card on to Working", () => {
    const state = board([item(3, { column: ready, labels: ["agent:developer"], task: task({ status: "todo" }) })]);
    const verdict = machineColumnFor(state, key(3), { column: ready, task: task({ status: "in_progress", activeRun: true }) }, cfg());
    expect(verdict?.column).toBe(working);
    expect(verdict?.transition).toBe("handOn");
  });

  it("R05: a run in Working keeps the card in Working", () => {
    const state = board([item(4, { column: working, labels: ["agent:developer"], task: task({ status: "in_progress", activeRun: true }) })]);
    expect(machineColumnFor(state, key(4), { task: task({ status: "in_progress", activeRun: true }) }, cfg())?.column).toBe(working);
  });

  it("R18 (CON-1858): o QA pega a entrega de uma pessoa parada em In Review sem gate: o hand-on leva o card a Working", () => {
    const labels = ["enhancement", "agent:qa"];
    const state = board([item(8, { column: inReview, labels, humanAssignees: ["leandro"], task: task({ status: "todo", assigneeRole: "qa" }) })]);
    const verdict = machineColumnFor(state, key(8), { column: inReview, task: task({ status: "in_progress", assigneeRole: "qa", activeRun: true }) }, cfg());
    expect(verdict?.column).toBe(working);
    expect(verdict?.ruleIds).toContain("R18-in-review-without-gates-returns-to-stage");
    // Homologation with complete gates and a frozen RC stays in In Review (R10).
    const hlg = board([item(9, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1"], task: task({ status: "todo", assigneeRole: "devops" }) })]);
    expect(machineColumnFor(hlg, key(9), { column: inReview, task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) }, cfg())?.column).not.toBe(working);
  });

  it("an unknown card is no opinion", () => {
    expect(machineColumnFor(board([item(6)]), key(999), {}, cfg())).toBeNull();
  });

  it("key matching is case-insensitive like itemKey", () => {
    const state = board([item(7, { repository: UI_REPO, column: ready, labels: ["agent:developer"], task: task({ status: "todo" }) })]);
    expect(machineColumnFor(state, `${UI_REPO.toUpperCase()}#7`, { task: task({ status: "in_progress", activeRun: true }) }, cfg())?.column).toBe(working);
  });

  it("R08: withColumn makes the cached board count the move toward the ceiling (ui-ppc#71)", () => {
    const state = board([1, 2, 3, 4].map((n) => item(n, { column: working, labels: ["agent:developer"], task: task({ status: "in_progress", activeRun: true }) })).concat(item(5, { labels: ["agent:developer"], task: task({ status: "todo", held: true }) })));
    // paperclip#451: a card counts when it carries an execution; the held Ready
    // task reserves nothing until the card moves to Working.
    const config = cfg({ maxWorking: 5 });
    expect(occupancy(state, config)).toBe(4);
    const moved = withColumn(state, key(5), working);
    expect(occupancy(moved, config)).toBe(5);
    expect(state.items[4]!.column).toBe(ready);
  });

  it("config: the machine enforces by default; shadow is the explicit rollback switch", () => {
    const base = { enabled: true, owner: "acme", token: "x", routing: { deliveryAgent: "dev" } };
    expect(parseConfig(base).config.boardMachine?.mode).toBe("enforce");
    expect(parseConfig({ ...base, boardMachine: { mode: "shadow" } }).config.boardMachine?.mode).toBe("shadow");
  });
});
