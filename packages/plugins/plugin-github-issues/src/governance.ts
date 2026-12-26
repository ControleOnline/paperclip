import { parseBacklogPromotion, type BacklogPromotionConfig } from "./backlog-promotion.js";
import { normalizeName, OPEN_ISSUE_KEY, type AdmissionConfig, type GitHubConnectorConfig } from "./config.js";

/**
 * ControleOnline fork (#45): the board is declared once, in the governance
 * repository, as a machine-readable file (board.json). The connector reads it
 * and derives the status lists, the repositories and the admission from it, so
 * the panel is no longer a second source that can diverge. A panel value only
 * wins when its field is listed in governance.overrides, and then the health
 * shows a warning while it diverges.
 */

export const BOARD_SEMANTICS = ["backlog", "queue", "in_progress", "review", "deploy", "blocked", "done"] as const;
export type BoardSemantics = (typeof BOARD_SEMANTICS)[number];

/** Panel fields that the governance board can provide. */
export const GOVERNED_FIELDS = ["openStatuses", "reopenStatuses", "humanWorkStatuses", "repositories", "admission", "backlogPromotion"] as const;
export type GovernedField = (typeof GOVERNED_FIELDS)[number];

export interface GovernanceSource {
  /** owner/repo of the governance repository. */
  repository: string;
  /** Path of the board file inside it. */
  path: string;
  /** Branch, tag or commit; null = the default branch. */
  ref: string | null;
  /** Panel fields that keep the panel value even when the board declares one. */
  overrides: GovernedField[];
}

export interface BoardColumn {
  name: string;
  semantics: BoardSemantics;
  movedBy: string[];
  limit: number | null;
}

export interface GovernanceBoard {
  columns: BoardColumn[];
  /** null = every repository of the owner. */
  repositories: string[] | null;
  admission: AdmissionConfig | null;
  /** Raw backlogPromotion block (#262); null = the board does not declare it. */
  backlogPromotion: Record<string, unknown> | null;
}

export interface ParsedBoard {
  board: GovernanceBoard | null;
  errors: string[];
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))] : [];
}

export function parseBoard(raw: unknown): ParsedBoard {
  const errors: string[] = [];
  const input = obj(raw);
  const columns: BoardColumn[] = [];
  for (const entry of Array.isArray(input.columns) ? input.columns : []) {
    const column = obj(entry);
    const name = typeof column.name === "string" ? column.name.trim() : "";
    const semantics = column.semantics as BoardSemantics;
    if (!name || !BOARD_SEMANTICS.includes(semantics)) {
      errors.push(`board column "${name || "?"}" needs a name and semantics (${BOARD_SEMANTICS.join(", ")})`);
      continue;
    }
    const limit = typeof column.limit === "number" && Number.isInteger(column.limit) && column.limit > 0 ? column.limit : null;
    columns.push({ name, semantics, movedBy: list(column.movedBy), limit });
  }
  if (columns.length === 0) errors.push("board declares no valid column");

  // "owner" (or an absent key) covers every repository of the owner.
  const repos = input.repositories;
  const repositories = Array.isArray(repos) ? list(repos) : null;

  let admission: AdmissionConfig | null = null;
  if (input.admission !== undefined) {
    const a = obj(input.admission);
    const max = a.maxOpenPerAgent;
    const maxWorking = a.maxWorking;
    admission = {
      maxOpenPerAgent: typeof max === "number" && Number.isInteger(max) && max > 0 ? max : null,
      maxWorking: typeof maxWorking === "number" && Number.isInteger(maxWorking) && maxWorking > 0 ? maxWorking : null,
      priority: list(a.priority).map(normalizeName),
      exclusiveAgent: typeof a.exclusiveAgent === "string" && a.exclusiveAgent.trim() ? a.exclusiveAgent.trim() : null,
      stages: list(a.stages),
      stageGate: a.stageGate === "priority" ? "priority" : "pipeline",
      dispatchOnPoll: a.dispatchOnPoll === true,
    };
  }
  const backlogPromotion = input.backlogPromotion === undefined ? null : obj(input.backlogPromotion);
  return { board: errors.length === 0 ? { columns, repositories, admission, backlogPromotion } : null, errors };
}

function names(board: GovernanceBoard, ...semantics: BoardSemantics[]): string[] {
  return board.columns.filter((c) => semantics.includes(c.semantics)).map((c) => normalizeName(c.name));
}

/**
 * #262: the board's backlogPromotion block says whether and in which order;
 * the columns come from the semantics: backlog -> first queue column, and the
 * queue, in_progress and review columns must be empty.
 */
function boardPromotion(board: GovernanceBoard, owner: string): BacklogPromotionConfig {
  const declared = board.backlogPromotion ?? {};
  const from = names(board, "backlog")[0];
  const to = names(board, "queue")[0];
  const watch = names(board, "queue", "in_progress");
  return parseBacklogPromotion({
    ...declared,
    ...(from ? { fromStatus: from } : {}),
    ...(to ? { toStatus: to } : {}),
    ...(watch.length ? { watchStatuses: watch } : {}),
  }, owner);
}

/**
 * What the board means for the connector:
 * - queue and in_progress columns open a task (the delivery agent's queue);
 * - deploy columns reopen a finished task for the publication round;
 * - in_progress columns with a human assignee belong to that person.
 */
export function boardValues(board: GovernanceBoard, owner: string): Pick<GitHubConnectorConfig, GovernedField> {
  const values: Pick<GitHubConnectorConfig, GovernedField> = {
    openStatuses: names(board, "queue", "in_progress"),
    reopenStatuses: names(board, "deploy"),
    humanWorkStatuses: names(board, "in_progress"),
    repositories: (board.repositories ?? []).map((r) => (r.includes("/") ? r : `${owner}/${r}`)),
    admission: board.admission ?? { maxOpenPerAgent: null, maxWorking: null, priority: [], exclusiveAgent: null, stages: [], stageGate: "pipeline", dispatchOnPoll: false },
    backlogPromotion: boardPromotion(board, owner),
  };
  return values;
}

function same(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => (Array.isArray(v) ? [...v].map((x) => (typeof x === "string" ? normalizeName(x) : x)).sort() : v);
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a)) {
    const ka = Object.keys(a as object);
    return ka.length === Object.keys(b as object).length && ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function show(value: unknown): string {
  return Array.isArray(value) ? value.join(", ") || "(none)" : JSON.stringify(value);
}

/**
 * Applies the board over the parsed panel config. Fields the board declares
 * replace the panel value unless the field is an override; any divergence is
 * reported so the panel shows it.
 */
export function applyGovernance(
  config: GitHubConnectorConfig,
  board: GovernanceBoard,
  rawPanel: Record<string, unknown>,
  overrides: readonly GovernedField[],
): { config: GitHubConnectorConfig; warnings: string[] } {
  const warnings: string[] = [];
  const governed = boardValues(board, config.owner);
  const next: GitHubConnectorConfig = { ...config };
  for (const field of GOVERNED_FIELDS) {
    if (field === "admission" && !board.admission) continue;
    if (field === "backlogPromotion" && !board.backlogPromotion) continue;
    // The panel's legacy migrations and defaults are not a manual choice.
    const panelSet = field === "admission" || field === "backlogPromotion" ? rawPanel[field] !== undefined : Array.isArray(rawPanel[field]) && (rawPanel[field] as unknown[]).length > 0;
    const diverges = panelSet && !same(config[field], governed[field]);
    if (overrides.includes(field)) {
      if (diverges) warnings.push(`governance: panel override of ${field} (${show(config[field])}) diverges from the governance board (${show(governed[field])})`);
      continue;
    }
    if (diverges) warnings.push(`governance: panel ${field} (${show(config[field])}) is ignored; the governance board sets ${show(governed[field])}`);
    (next as unknown as Record<string, unknown>)[field] = governed[field];
  }
  // #203: Simultaneous tasks is an operator field in the plugin panel. When
  // explicitly set there it wins over board.json, so changing 1 -> 5 in the
  // panel applies on the next admission without editing governance or code.
  const panelAdmission = obj(rawPanel.admission);
  const panelMaxWorking = panelAdmission.maxWorking;
  if (typeof panelMaxWorking === "number" && Number.isInteger(panelMaxWorking) && panelMaxWorking >= 1 && panelMaxWorking <= 50) {
    next.admission = { ...next.admission, maxWorking: panelMaxWorking };
  }
  if (!next.openStatuses.length) next.openStatuses = [OPEN_ISSUE_KEY];
  return { config: next, warnings };
}

export function parseGovernanceSource(raw: unknown, owner: string, warnings: string[]): GovernanceSource | null {
  const input = obj(raw);
  const repoRaw = typeof input.repository === "string" ? input.repository.trim() : "";
  if (!repoRaw) return null;
  const repository = repoRaw.includes("/") ? repoRaw : `${owner}/${repoRaw}`;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    warnings.push(`Ignored invalid governance repository "${repoRaw}"`);
    return null;
  }
  const overrides = list(input.overrides).filter((f): f is GovernedField => (GOVERNED_FIELDS as readonly string[]).includes(f));
  const path = (typeof input.path === "string" && input.path.trim() ? input.path.trim() : "board.json").replace(/^\/+/, "");
  const ref = typeof input.ref === "string" && input.ref.trim() ? input.ref.trim() : null;
  return { repository, path, ref, overrides };
}
