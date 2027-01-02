import { describe, expect, it } from "vitest";
import { applyDecision, BOARD_COLUMNS, checkInvariants, decideBoard, type BoardItem, type BoardState } from "../src/board-machine.js";
import { action, at, board, cfg, find, GATES, item, kinds, NA, task, UI_REPO } from "./board-machine-fixtures.js";

// paperclip#348: every deviation already seen on the real board becomes a
// scenario that cannot come back.
const { working, ready, backlog, blocked, inReview, deploy, done } = BOARD_COLUMNS;
const running = (n: number, partial: Partial<BoardItem> = {}) =>
  item(n, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }), ...partial });

describe("board-machine: desvios históricos (paperclip#348)", () => {
  it("paginação acima de 2.000 itens não reseta coluna", () => {
    const columns = [backlog, ready, working, inReview, blocked, done];
    const items = Array.from({ length: 2600 }, (_, i) => item(i + 1, {
      column: columns[i % columns.length]!,
      labels: i % 6 === 2 ? ["agent:developer", NA] : [],
      task: i % 6 === 2 ? task({ status: "in_progress", activeRun: true }) : null,
    }));
    // A page that did not load: unknown, which is not "outside the project".
    for (let i = 2600; i < 2650; i += 1) items.push(item(i + 1, { column: null, inProject: null }));
    const decision = decideBoard(board(items), cfg());
    const resets = decision.transitions.filter((t) => t.actions.some((a) => a.kind === "moveColumn" && (a.to === backlog || a.to === ready)));
    expect(resets).toEqual([]);
    expect(decision.transitions.filter((t) => t.number > 2600).every((t) => t.name === "none")).toBe(true);
    expect(decision.summary.columns[working]).toBe(433);
  });

  it("fingerprint ou poll 'unchanged' não consome hand-off pendente", () => {
    const c = cfg();
    const pending = item(1, { column: working, labels: ["agent:developer:done", "agent:qa", NA], task: task({ status: "in_progress", activeRun: true }) });
    // The run is still active: the hand-off waits, nothing is consumed.
    expect(at(decideBoard(board([pending]), c), 1).name).toBe("none");
    const ended = board([{ ...pending, task: { ...pending.task!, activeRun: false } }]);
    const first = decideBoard(ended, c);
    const second = decideBoard(ended, c);
    // Same read, same decision, every round, until the state changes.
    expect(second).toEqual(first);
    expect(at(first, 1).name).toBe("labelHandoff");
    expect(action(at(first, 1), "assign")?.role).toBe("qa");
  });

  it("tarefa estacionada em monitor não ocupa o teto (deadlock da ui-products#80)", () => {
    const tracker = item(80, {
      repository: "ControleOnline/ui-products",
      column: working,
      labels: ["agent:developer", NA],
      task: task({ status: "todo", monitorAt: "2026-12-27T16:13:00.000Z" }),
    });
    const subIssues = [item(98, { repository: "ControleOnline/ui-orders", labels: [NA] }), item(503), item(87)];
    const decision = decideBoard(board([running(1), running(2), running(3), running(4), tracker, ...subIssues]), cfg({ maxWorking: 5 }));
    expect(decision.summary.occupancy).toBe(4);
    expect(decision.summary.admitted).toBe(1);
    expect(at(decision, 80, "ControleOnline/ui-products").ruleIds).toEqual(["R08-ceiling-counts-whole-working-column"]);
  });

  it("teto não conta Deploy nem nada fora de Working", () => {
    const items = [
      ...[1, 2, 3, 4].map((n) => item(n, { column: deploy, labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) })),
      ...[5, 6, 7].map((n) => item(n, { column: inReview, labels: [...GATES], task: task({ status: "done", assigneeRole: "devops" }) })),
      ...[8, 9].map((n) => item(n, { column: done, labels: [...GATES], task: task({ status: "done" }) })),
      ...[10, 11].map((n) => item(n, { column: blocked, labels: ["agent:developer"], task: task({ status: "in_progress", activeRun: true }) })),
      ...[20, 21, 22, 23, 24].map((n) => item(n)),
    ];
    const decision = decideBoard(board(items, { lastPublicationAt: "2026-12-27T14:45:00.000Z" }), cfg({ maxWorking: 3 }));
    expect(decision.summary.occupancy).toBe(0);
    expect(decision.summary.admitted).toBe(3);
  });

  it("admissão conta Working manual sem execução no teto; card de pessoa sem agente fica fora (paperclip#348 29/12)", () => {
    const manual = item(3, { column: working, labels: ["agent:qa"] });
    const decision = decideBoard(board([
      item(1, { column: working, humanAssignees: ["some-person"] }),
      item(2, { column: working, humanAssignees: ["another-person"], labels: ["agent:developer"] }),
      manual,
      item(10), item(11), item(12), item(13),
    ]), cfg({ maxWorking: 3 }));
    // Teto = execuções de agente (ordem 29/12 20:35; paperclip#451 02/01): os
    // cards 1 e 2, de pessoa e sem task de agente, não seguram vaga; o card
    // manual 3 ainda não tem execução, mas ganha a dele nesta rodada e segura.
    expect(decision.summary.occupancy).toBe(0);
    expect(decision.summary.admitted).toBe(2);
    // The manual card without an execution gets its one execution, in place.
    expect(at(decision, 3).name).toBe("workingWithoutTask");
    expect(kinds(at(decision, 3))).not.toContain("moveColumn");
  });

  it("auto-add nunca reseta a coluna de item existente", () => {
    const c = cfg();
    const state = board([
      running(1),
      item(2, { labels: ["agent:developer"] }),
      // Homologação legítima (gate completo + RC congelada): R18 não a devolve.
      item(3, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1"] }),
      item(4, { column: blocked, labels: ["agent:developer"] }),
    ], { lastPublicationAt: "2026-12-27T14:45:00.000Z" });
    const decision = decideBoard(state, c);
    expect(decision.transitions.flatMap((t) => t.actions).some((a) => a.kind === "moveColumn")).toBe(false);
    // ui-ppc#116 (2026-12-24): the auto-add reset a Working card to Ready.
    const toReady: BoardState = { ...state, items: state.items.map((i) => (i.number === 1 ? { ...i, column: ready } : i)) };
    expect(checkInvariants(state, toReady, c).map((v) => v.ruleId)).toContain("R05-working-stays-until-in-review");
    const toBacklog: BoardState = { ...state, items: state.items.map((i) => (i.number === 2 ? { ...i, column: backlog } : i)) };
    expect(checkInvariants(state, toBacklog, c).map((v) => v.ruleId)).toContain("R14-new-issue-in-backlog-autoadd-never-resets");
  });

  it("DevOps em Working: nunca faz hand-on nem trabalha card sem gates", () => {
    const c = cfg();
    const gates = item(1, { labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) });
    expect(at(decideBoard(board([gates]), c), 1).name).toBe("none");
    const moved = board([{ ...gates, column: working }]);
    expect(checkInvariants(board([gates]), moved, c).map((v) => v.ruleId)).toContain("R07-gates-complete-wake-devops-handoff-in-review");
    const stray = item(2, { column: working, labels: ["agent:devops", NA], task: task({ status: "todo", assigneeRole: "devops", monitorAt: "2026-12-28T12:00:00.000Z" }) });
    const t = at(decideBoard(board([stray]), c), 2);
    expect(action(t, "removeLabel")?.label).toBe("agent:devops");
    expect(action(t, "assign")?.role).toBe("developer");
    expect(t.ruleIds).toContain("R07-gates-complete-wake-devops-handoff-in-review");
    const strayRunning = board([{ ...stray, task: { ...stray.task!, status: "in_progress" as const, activeRun: true, monitorAt: null } }]);
    expect(checkInvariants(strayRunning, strayRunning, c).map((v) => v.ruleId)).toContain("R07-gates-complete-wake-devops-handoff-in-review");
  });

  it("hand-on sem label: coluna e label de dono saem na mesma transição", () => {
    const started = item(1, { labels: [NA], task: task({ status: "in_progress", activeRun: true }) });
    const t = at(decideBoard(board([started]), cfg()), 1);
    expect(t.name).toBe("handOn");
    expect(kinds(t)).toEqual(["handOn", "addLabel"]);
    expect(action(t, "addLabel")?.label).toBe("agent:developer");
  });

  it("tarefa done presa em Working sem label de estágio volta a andar, sem memória escondida (#361)", () => {
    const c = cfg();
    // app-community#2155: Design/UX accepted a task without a screen and removed its label.
    const stranded = item(2155, { repository: UI_REPO, column: working, labels: [NA], task: task({ id: "CON-1593", status: "done", assigneeRole: "design-ux" }) });
    const state = board([stranded]);
    const first = decideBoard(state, c);
    const t = at(first, 2155, UI_REPO);
    expect(action(t, "assign")).toMatchObject({ role: "developer", createTask: false });
    expect(action(t, "addLabel")?.label).toBe("agent:developer");
    expect(kinds(t)).not.toContain("moveColumn");
    const after = applyDecision(state, first);
    expect(find(after, 2155, UI_REPO)).toMatchObject({ column: working, task: { id: "CON-1593", status: "todo", assigneeRole: "developer" } });
    // The state alone decides: the same read gives the same transition again.
    expect(decideBoard(state, c)).toEqual(first);
  });

  it("done numa RC com a issue aberta vai para In Review, não para Done (#356)", () => {
    const rc = [...GATES, "agent:devops", "rc/1.10.312-rc.2"];
    const decision = decideBoard(board([
      item(2029, { column: done, labels: rc, task: task({ status: "done", assigneeRole: "devops" }) }),
      item(2030, { column: working, labels: rc, task: task({ status: "done", assigneeRole: "devops" }) }),
      item(2031, { column: done, labels: [...rc, "agent:devops:production"], task: task({ status: "done", assigneeRole: "devops" }) }),
    ], { lastPublicationAt: "2026-12-27T14:45:00.000Z" }), cfg());
    expect(action(at(decision, 2029), "handOff")).toMatchObject({ from: done, to: inReview });
    expect(action(at(decision, 2030), "handOff")).toMatchObject({ from: working, to: inReview });
    expect(at(decision, 2031).name).toBe("none");
  });
});
