import { describe, expect, it } from "vitest";
import {
  applyDecision,
  BOARD_COLUMNS,
  checkInvariants,
  decideBoard,
  eligibleReady,
  gatesComplete,
  itemKey,
  occupancy,
  parkedOnMonitor,
  type BoardConfig,
  type BoardState,
} from "../src/board-machine.js";
import { agentsStep, board, cfg, generateBoard, item, rng } from "./board-machine-fixtures.js";

// paperclip#348: the whole board, decided round after round with a tiny
// in-memory applier and seeded agents finishing work, until it is stable.
// Every round asserts the machine's invariants (named by rule).
const { ready, working, inReview, backlog, blocked, deploy, deployHlg } = BOARD_COLUMNS;
const ROUND_MINUTES = 15;

interface SimResult {
  rounds: number;
  final: BoardState;
  violations: string[];
  executions: Map<string, Set<string>>;
  gatesSeen: Set<string>;
  dwell: number[];
  publications: number[];
  promotionsWithReadyOpen: number;
}

function simulate(initial: BoardState, config: BoardConfig, seed: number, maxRounds: number): SimResult {
  const r = rng(seed);
  let state = initial;
  const violations: string[] = [];
  const executions = new Map<string, Set<string>>();
  const gatesSeen = new Set<string>();
  const inReviewSince = new Map<string, number>();
  const dwell: number[] = [];
  const publications: number[] = [];
  let promotionsWithReadyOpen = 0;
  let quiet = 0;
  let rounds = 0;
  for (; rounds < maxRounds; rounds += 1) {
    const decision = decideBoard(state, config);
    const next = applyDecision(state, decision, { publish: true });
    for (const v of checkInvariants(state, next, config)) {
      if (violations.length < 20) violations.push(`round ${rounds}: ${v.ruleId} ${v.key ?? "board"}: ${v.message}`);
    }
    if (decision.summary.published > 0) publications.push(Date.parse(state.now));
    if (decision.summary.promoted > 0 && state.items.some((i) => i.state === "open" && i.column === ready)) promotionsWithReadyOpen += 1;
    for (const i of next.items) {
      const key = itemKey(i);
      if (i.task) {
        const ids = executions.get(key) ?? new Set<string>();
        ids.add(i.task.id);
        executions.set(key, ids);
      }
      if (i.state === "open" && (i.column === ready || i.column === working) && gatesComplete(i.labels)) gatesSeen.add(key);
      const reviewing = i.state === "open" && i.column === inReview;
      if (reviewing && !inReviewSince.has(key)) inReviewSince.set(key, rounds);
      if (!reviewing && inReviewSince.has(key)) {
        dwell.push(rounds - inReviewSince.get(key)!);
        inReviewSince.delete(key);
      }
    }
    const active = decision.transitions.some((t) => t.name !== "none");
    const nextMs = Date.parse(next.now);
    // paperclip#451: a homologated card waiting for the hourly publication is
    // pending work too (faster refill can land the last one between batches).
    const busy = next.items.some((i) => i.task?.activeRun || (i.state === "open" && i.task && parkedOnMonitor(i.task.status, i.task.monitorAt, nextMs))
      || (i.state === "open" && i.column === inReview && i.labels.includes("agent:devops:done") && !i.labels.includes("agent:devops:production")));
    if (!active && !busy) {
      quiet += 1;
      if (quiet >= 2) {
        state = next;
        break;
      }
    } else {
      quiet = 0;
    }
    state = agentsStep(next, r, ROUND_MINUTES);
  }
  return { rounds, final: state, violations, executions, gatesSeen, dwell, publications, promotionsWithReadyOpen };
}

describe("board-machine: simulação do board inteiro (paperclip#348)", () => {
  it("2.500+ itens rodada após rodada até estabilizar: teto, reposição, gates até In Review, sem Working→Ready, sem duplicidade, In Review e Backlog/Blocked intocados, publicação horária esvazia In Review", () => {
    const { state: initial, config } = generateBoard(348);
    expect(initial.items.length).toBeGreaterThanOrEqual(2500);
    const untouchable = new Map(initial.items.filter((i) => i.column === backlog || i.column === blocked).map((i) => [itemKey(i), JSON.stringify(i)]));
    const result = simulate(initial, config, 20261227, 6000);

    // Every round: ceiling, refill, Working->Ready, duplicates, In Review,
    // Backlog/Blocked, DevOps, gates -> DevOps (checkInvariants).
    expect(result.violations).toEqual([]);
    expect(result.rounds).toBeLessThan(6000);

    const open = result.final.items.filter((i) => i.state === "open");
    // Refill until nothing eligible is left in Ready.
    expect(eligibleReady(result.final, config)).toBe(0);
    expect(open.filter((i) => i.column === ready).every((i) => (i.humanAssignees?.length ?? 0) > 0)).toBe(true);
    // Working drained except the cards people work by hand.
    expect(open.filter((i) => i.column === working).every((i) => (i.humanAssignees?.length ?? 0) > 0)).toBe(true);
    // Cards de pessoa não seguram vaga de agente (paperclip#348 29/12).
    expect(occupancy(result.final, config)).toBe(0);
    // Hourly publication drained In Review, Deploy published.
    expect(open.filter((i) => i.column === inReview || i.column === deploy || i.column === deployHlg)).toEqual([]);
    expect(result.dwell.length).toBeGreaterThan(100);
    expect(Math.max(...result.dwell)).toBeLessThanOrEqual(60 / ROUND_MINUTES + 1);
    for (let i = 1; i < result.publications.length; i += 1) {
      expect(result.publications[i]! - result.publications[i - 1]!).toBeGreaterThanOrEqual(60 * 60_000);
    }
    // Every gates-complete card reached In Review (and was published).
    expect(result.gatesSeen.size).toBeGreaterThan(100);
    const finalByKey = new Map(result.final.items.map((i) => [itemKey(i), i]));
    for (const key of result.gatesSeen) {
      const card = finalByKey.get(key)!;
      expect(card.state === "closed" || card.column === inReview).toBe(true);
    }
    // One execution per issue, for the whole run.
    expect([...result.executions.values()].every((ids) => ids.size === 1)).toBe(true);
    // Backlog and Blocked are exactly as they were.
    for (const [key, before] of untouchable) expect(JSON.stringify(finalByKey.get(key))).toBe(before);
  }, 180_000);

  it("Backlog promovido por grupo só quando Ready limpar, e o board drena até o fim", () => {
    const items = [
      ...Array.from({ length: 12 }, (_, i) => item(i + 1)),
      ...Array.from({ length: 24 }, (_, i) => item(100 + i, { column: backlog, block: `pkg-${Math.floor(i / 3)}` })),
    ];
    const config = cfg({ maxWorking: 3, backlogPromotion: { enabled: true } });
    const result = simulate(board(items), config, 7, 3000);
    expect(result.violations).toEqual([]);
    expect(result.promotionsWithReadyOpen).toBe(0);
    const open = result.final.items.filter((i) => i.state === "open");
    expect(open).toEqual([]);
  }, 60_000);
});
