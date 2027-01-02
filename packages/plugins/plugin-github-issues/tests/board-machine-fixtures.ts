import { designGateSatisfied } from "../src/design.js";
import {
  BOARD_COLUMNS,
  boardConfig,
  itemKey,
  parkedOnMonitor,
  type BoardAction,
  type BoardConfig,
  type BoardDecision,
  type BoardItem,
  type BoardState,
  type BoardTask,
  type BoardTransition,
} from "../src/board-machine.js";

// paperclip#348: builders for the board decision machine tests. 2026-12-27 is
// a Sunday; 15:00Z is 12:00 BRT (outside the Sunday 09:00 window).
export const NOW = "2026-12-27T15:00:00.000Z";
export const API_REPO = "ControleOnline/api-platform-common";
export const UI_REPO = "ControleOnline/app-community";
export const GOV_REPO = "ControleOnline/agents-brain-community";
export const NA = "agent:design-ux:design-nao-aplicavel";
export const GATES = ["agent:developer:done", "agent:qa:accepted", "agent:security:accepted", NA];

let seq = 0;

export function task(partial: Partial<BoardTask> = {}): BoardTask {
  seq += 1;
  return { id: `task-${seq}`, status: "todo", assigneeRole: "developer", activeRun: false, monitorAt: null, ...partial };
}

export function item(number: number, partial: Partial<BoardItem> = {}): BoardItem {
  return { repository: API_REPO, number, title: `Task ${number}`, state: "open", column: BOARD_COLUMNS.ready, inProject: true, labels: [], task: null, ...partial };
}

export function board(items: BoardItem[], extra: Partial<BoardState> = {}): BoardState {
  return { now: NOW, items, ...extra };
}

export function cfg(overrides: Partial<BoardConfig> = {}): BoardConfig {
  return boardConfig(overrides);
}

export function at(decision: BoardDecision, number: number, repository = API_REPO): BoardTransition {
  const key = itemKey({ repository, number });
  const found = decision.transitions.find((t) => t.key === key);
  if (!found) throw new Error(`no transition for ${key}`);
  return found;
}

export function kinds(t: BoardTransition): string[] {
  return t.actions.map((a) => a.kind);
}

export function action<K extends BoardAction["kind"]>(t: BoardTransition, kind: K): Extract<BoardAction, { kind: K }> | undefined {
  return t.actions.find((a): a is Extract<BoardAction, { kind: K }> => a.kind === kind);
}

export function find(state: BoardState, number: number, repository = API_REPO): BoardItem {
  const key = itemKey({ repository, number });
  const found = state.items.find((i) => itemKey(i) === key);
  if (!found) throw new Error(`no item ${key}`);
  return found;
}

// ---------------------------------------------------------------------------
// Seeded whole-board generator and simulated agents
// ---------------------------------------------------------------------------

/** mulberry32: small deterministic PRNG. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GeneratedBoard {
  state: BoardState;
  config: BoardConfig;
}

const plus = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();

/**
 * 2,500+ items across every column, label mix and task state, shaped like the
 * real board (Ready ~200, Working at the ceiling with manual and parked cards,
 * Backlog and Done in the thousands, cards outside the project, unknown reads).
 */
export function generateBoard(seed: number): GeneratedBoard {
  const r = rng(seed);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
  const items: BoardItem[] = [];
  let n = 0;
  const add = (partial: Partial<BoardItem>) => {
    n += 1;
    items.push(item(n, partial));
  };
  const apiRepos = ["ControleOnline/api-platform-common", "ControleOnline/api-platform-orders", "ControleOnline/api-community"];
  const uiRepos = ["ControleOnline/app-community", "ControleOnline/ui-orders", "ControleOnline/ui-common"];

  // Ready: the queue the machine drains.
  for (let i = 0; i < 110; i += 1) add({ repository: pick(apiRepos), labels: r() < 0.3 ? [pick(["p1", "p2", "p3"])] : [] });
  for (let i = 0; i < 40; i += 1) add({ repository: pick(uiRepos), title: `Tela ${i}` });
  for (let i = 0; i < 20; i += 1) add({ repository: pick(apiRepos), labels: ["agent:developer:done", "agent:qa", NA] });
  for (let i = 0; i < 10; i += 1) add({ repository: pick(apiRepos), labels: [...GATES] });
  for (let i = 0; i < 6; i += 1) add({ repository: GOV_REPO, title: `[governanca] regra ${i}` });
  for (let i = 0; i < 3; i += 1) add({ repository: pick(apiRepos), labels: ["agent:sysadmin"] });
  for (let i = 0; i < 4; i += 1) add({ repository: pick(apiRepos), labels: ["servidor-fora"] });
  for (let i = 0; i < 4; i += 1) add({ repository: pick(apiRepos), humanAssignees: ["some-person"] });
  for (let i = 0; i < 4; i += 1) add({ repository: pick(apiRepos), labels: ["agent:developer", NA], task: task({ status: "todo", monitorAt: plus(NOW, 120) }) });

  // Working: at the ceiling of 5 (parked tracker not counted).
  add({ column: BOARD_COLUMNS.working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) });
  add({ column: BOARD_COLUMNS.working, humanAssignees: ["some-person"] });
  add({ column: BOARD_COLUMNS.working, humanAssignees: ["another-person"], labels: ["agent:qa"] });
  add({ column: BOARD_COLUMNS.working, labels: ["agent:developer", NA], task: task({ status: "todo", monitorAt: plus(NOW, 180) }) });
  add({ column: BOARD_COLUMNS.working, labels: [], task: task({ status: "done" }) });
  add({ column: BOARD_COLUMNS.working, labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "security" }) });

  // In Review, Deploy, Done (open RC and closed), Backlog, Blocked.
  for (let i = 0; i < 20; i += 1) add({ column: BOARD_COLUMNS.inReview, labels: [...GATES, "agent:devops:done", "rc/1.10.300-rc.1"], task: task({ status: "done", assigneeRole: "devops" }) });
  for (let i = 0; i < 3; i += 1) add({ column: BOARD_COLUMNS.deploy, labels: [...GATES], task: task({ status: "todo", assigneeRole: "devops" }) });
  for (let i = 0; i < 2; i += 1) add({ column: BOARD_COLUMNS.deployHlg, labels: [...GATES], task: task({ status: "done", assigneeRole: "developer" }) });
  for (let i = 0; i < 3; i += 1) add({ column: BOARD_COLUMNS.done, labels: [...GATES, "rc/1.10.312-rc.2"], task: task({ status: "done", assigneeRole: "devops" }) });
  for (let i = 0; i < 1000; i += 1) add({ state: "closed", column: BOARD_COLUMNS.done, labels: [...GATES, "agent:devops:production"], task: r() < 0.5 ? task({ status: "done" }) : null });
  for (let i = 0; i < 1100; i += 1) {
    add({
      column: BOARD_COLUMNS.backlog,
      repository: pick([...apiRepos, ...uiRepos, GOV_REPO]),
      labels: r() < 0.2 ? [pick(["agent:developer", "agent:qa", "p1"])] : [],
      task: r() < 0.1 ? task({ status: pick(["todo", "backlog", "done"] as const) }) : null,
    });
  }
  for (let i = 0; i < 150; i += 1) {
    add({ column: BOARD_COLUMNS.blocked, labels: r() < 0.3 ? [...GATES] : ["agent:developer"], task: r() < 0.5 ? task({ status: pick(["blocked", "todo", "done"] as const) }) : null });
  }
  for (let i = 0; i < 15; i += 1) add({ column: null, inProject: false, labels: ["agent:developer"] });
  for (let i = 0; i < 5; i += 1) add({ column: null, inProject: null, labels: ["agent:developer"] });

  const config = cfg({
    maxWorking: 5,
    governanceRepositories: [GOV_REPO],
    repositoryOwners: [{ match: GOV_REPO, role: "cto" }],
  });
  return { state: board(items), config };
}

const OPERATIONAL = new Set<string>([BOARD_COLUMNS.ready, BOARD_COLUMNS.working, BOARD_COLUMNS.deploy, BOARD_COLUMNS.deployHlg]);

function finish(item: BoardItem, r: () => number): BoardItem {
  const task = item.task!;
  const role = task.assigneeRole ?? "developer";
  let labels = item.labels.filter((l) => l !== `agent:${role}`);
  const add = (...more: string[]) => {
    for (const l of more) if (!labels.includes(l)) labels.push(l);
  };
  let state = item.state;
  // A crashed run: the same execution must be reopened, never duplicated (R02).
  if (r() < 0.03) return { ...item, task: { ...task, status: "cancelled", activeRun: false } };
  switch (role) {
    case "design-ux":
      if (!designGateSatisfied(labels)) add("agent:design-ux:prototype-accepted", "agent:developer");
      else add("agent:design-ux:accepted");
      break;
    case "developer":
      add("agent:developer:done", "agent:qa");
      break;
    case "qa":
      if (r() < 0.15) add("agent:qa:rejected");
      else add("agent:qa:accepted", "agent:security");
      break;
    case "security":
      add("agent:security:accepted");
      break;
    case "devops":
      if (item.column === BOARD_COLUMNS.deploy || item.column === BOARD_COLUMNS.deployHlg) {
        state = "closed";
        add("agent:devops:production");
      } else {
        add("agent:devops:done", "rc/1.10.400-rc.1");
      }
      break;
    default:
      // CTO / SysAdmin finish their own work with every gate accepted.
      labels = labels.filter((l) => !/^agent:[^:]+$/.test(l));
      add("agent:developer:done", "agent:qa:accepted", "agent:security:accepted", "agent:design-ux:design-nao-aplicavel");
  }
  return { ...item, state, labels, task: { ...task, status: "done", activeRun: false } };
}

/**
 * One poll interval (15 min) of simulated agents: a todo task the plugin gave
 * them in an operational column starts; a running one may finish its stage and
 * swap its stage label for the next one, as the agents do.
 */
export function agentsStep(state: BoardState, r: () => number, minutes = 15): BoardState {
  const nowMs = Date.parse(state.now) + minutes * 60_000;
  const items = state.items.map((item) => {
    const t = item.task;
    if (!t || item.state === "closed" || t.humanOwned || !OPERATIONAL.has(item.column ?? "")) return item;
    if (t.status === "todo" && !t.activeRun) {
      if (parkedOnMonitor(t.status, t.monitorAt, nowMs)) return item;
      return r() < 0.85 ? { ...item, task: { ...t, status: "in_progress" as const, activeRun: true } } : item;
    }
    if (t.status === "in_progress" && t.activeRun && r() < 0.6) return finish(item, r);
    return item;
  });
  return { ...state, now: new Date(nowMs).toISOString(), items };
}

/**
 * paperclip#451: the ceiling counts roles executing (one execution per role),
 * so a test that fills the ceiling needs Ready cards of different roles.
 */
export const ROLES = ["cto", "security", "design-ux", "developer", "qa"] as const;

export function roleItem(number: number, role: string, partial: Partial<BoardItem> = {}): BoardItem {
  return item(number, { labels: [`agent:${role}`, NA], ...partial });
}
