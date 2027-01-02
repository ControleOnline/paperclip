import { describe, expect, it } from "vitest";
import { applyDecision, BOARD_COLUMNS, checkInvariants, decideBoard, laneExecuting, occupancy } from "../src/board-machine.js";
import { at, board, cfg, item, NA, task } from "./board-machine-fixtures.js";

// paperclip#451 (Luiz, 02/01/2027 15:2x): "o teto é 5 execuções e fim". The
// only work outside it is a separate lane, one execution at a time:
// SysAdmin; when the SysAdmin is not executing, the Manager; when the Manager
// is not executing, the CTO. Cards are not executions.
const { working } = BOARD_COLUMNS;
const dev = (n: number) => item(n, { labels: ["agent:developer", NA] });

describe("R08 (paperclip#451): 5 execuções e fim; fila SysAdmin > Manager > CTO fora do teto", () => {
  it("conta execuções, não cards: card em Working sem execução de agente não ocupa vaga", () => {
    const state = board([
      // A finished round waiting for its move and a manual card: no execution.
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "done" }) }),
      item(2, { column: working, labels: ["agent:developer", NA] }),
      item(3, { column: working, labels: ["agent:qa", "agent:developer:done", NA], task: task({ status: "in_progress", assigneeRole: "qa", activeRun: true }) }),
      ...Array.from({ length: 6 }, (_, i) => dev(100 + i)),
    ]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    expect(decision.summary.occupancy).toBe(1);
    const after = applyDecision(state, decision);
    expect(occupancy(after, c)).toBeLessThanOrEqual(5);
    expect(checkInvariants(state, after, c).filter((v) => v.ruleId === "R08-ceiling-counts-whole-working-column")).toEqual([]);
  });

  it("várias execuções do mesmo papel contam até o teto (não é um por papel)", () => {
    const state = board(Array.from({ length: 7 }, (_, i) => dev(100 + i)));
    const decision = decideBoard(state, cfg({ maxWorking: 5 }));
    expect(decision.summary.admitted).toBe(5);
  });

  it("CTO, Manager e SysAdmin não ocupam o teto; a fila roda uma por vez, SysAdmin primeiro", () => {
    const state = board([
      ...Array.from({ length: 5 }, (_, i) => item(i + 1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) })),
      item(10, { labels: ["agent:cto"] }),
      item(11, { labels: ["agent:manager"] }),
      item(12, { labels: ["agent:sysadmin"] }),
      dev(100),
    ]);
    const decision = decideBoard(state, cfg({ maxWorking: 5 }));
    expect(decision.summary.occupancy).toBe(5);
    expect(at(decision, 100).name).toBe("none");
    expect(at(decision, 12).name).toBe("admit");
    // The SysAdmin takes the lane: Manager and CTO wait for it.
    expect(at(decision, 11).name).toBe("none");
    expect(at(decision, 10).name).toBe("none");
  });

  it("sem SysAdmin executando, o Manager vai antes do CTO; com o Manager executando, o CTO espera", () => {
    const c = cfg({ maxWorking: 5 });
    const first = decideBoard(board([item(10, { labels: ["agent:cto"] }), item(11, { labels: ["agent:manager"] })]), c);
    expect(at(first, 11).name).toBe("admit");
    expect(at(first, 10).name).toBe("none");
    const managerRunning = board([
      item(11, { column: working, labels: ["agent:manager"], task: task({ status: "in_progress", assigneeRole: "manager", activeRun: true }) }),
      item(10, { labels: ["agent:cto"] }),
    ]);
    expect(laneExecuting(managerRunning, c)).toBe(true);
    expect(at(decideBoard(managerRunning, c), 10).name).toBe("none");
    // The Manager finished: the CTO goes.
    const managerDone = board([
      item(11, { state: "closed", column: BOARD_COLUMNS.done, labels: ["agent:manager"], task: task({ status: "done", assigneeRole: "manager" }) }),
      item(10, { labels: ["agent:cto"] }),
    ]);
    expect(at(decideBoard(managerDone, c), 10).name).toBe("admit");
  });

  it("o SysAdmin entra mesmo com o CTO executando", () => {
    const state = board([
      item(10, { column: working, labels: ["agent:cto"], task: task({ status: "in_progress", assigneeRole: "cto", activeRun: true }) }),
      item(12, { labels: ["agent:sysadmin"] }),
    ]);
    expect(at(decideBoard(state, cfg()), 12).name).toBe("admit");
  });

  it("a fila é configurável", () => {
    const state = board([item(10, { labels: ["agent:cto"] }), item(11, { labels: ["agent:manager"] })]);
    const decision = decideBoard(state, cfg({ priorityLane: ["sysadmin", "cto", "manager"] }));
    expect(at(decision, 10).name).toBe("admit");
    expect(at(decision, 11).name).toBe("none");
  });
});
