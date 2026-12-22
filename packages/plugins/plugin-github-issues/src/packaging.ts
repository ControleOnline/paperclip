/**
 * ControleOnline fork (#311): issues that belong together enter as one
 * package, under a parent issue, instead of as loose "packages of one".
 *
 * A package is always a native GitHub sub-issue tree (agents-brain-community#499).
 * People and agents that create issues with the owner token create them loose,
 * so the connector detects evident siblings when a loose issue enters an open
 * column (import or promotion) and groups them:
 *
 * - `title`: the same normalized title in different repositories;
 * - `series`: titles that carry the same "[x n/N]" series marker;
 * - `batch`: issues the same author created within a few minutes.
 *
 * `title` and `series` are unambiguous, so in "create" mode the connector
 * creates the parent and attaches the siblings as sub-issues. `batch` is a
 * guess (one author opens unrelated issues in a row all the time), so it only
 * alerts the Manager. Queue, admission and parallelism do not change.
 */
import type { GitHubRawIssue } from "./github-client.js";

export type PackageGroupingMode = "off" | "alert" | "create";
export type SiblingKind = "title" | "series" | "batch";

export interface PackagesConfig {
  /** off: do nothing. alert: alert the Manager. create: create the parent for title/series siblings. */
  grouping: PackageGroupingMode;
  /** owner/repo (or repo) that receives the parents. null = the repository of the oldest sibling. */
  parentRepository: string | null;
  /** Parents created in one sync at most; the rest wait for the next one. */
  maxParentsPerPass: number;
  /** Window of the batch heuristic, in minutes. */
  batchWindowMinutes: number;
  /** Fewest issues that make a batch. */
  batchMinSize: number;
  /** Agent (the Manager) that receives the loose-issue alerts. null = connector health only. */
  alertAgentId: string | null;
  /**
   * #311 item 2: the parent's task carries the whole package to one agent and
   * the children get no task of their own. Off by default: it changes how many
   * tasks admission counts, which needs the owner's order.
   */
  executeAsOne: boolean;
}

export const PACKAGES_DEFAULTS: PackagesConfig = {
  grouping: "create",
  parentRepository: null,
  maxParentsPerPass: 5,
  batchWindowMinutes: 5,
  batchMinSize: 3,
  alertAgentId: null,
  executeAsOne: false,
};

/** GitHub accepts at most 100 sub-issues per parent. */
export const MAX_CHILDREN = 100;

export function parsePackages(value: unknown): PackagesConfig {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const int = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
  const text = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
  return {
    grouping: raw.grouping === "off" || raw.grouping === "alert" || raw.grouping === "create" ? raw.grouping : PACKAGES_DEFAULTS.grouping,
    parentRepository: text(raw.parentRepository),
    maxParentsPerPass: int(raw.maxParentsPerPass, PACKAGES_DEFAULTS.maxParentsPerPass, 0, 50),
    batchWindowMinutes: int(raw.batchWindowMinutes, PACKAGES_DEFAULTS.batchWindowMinutes, 0, 120),
    batchMinSize: int(raw.batchMinSize, PACKAGES_DEFAULTS.batchMinSize, 2, 100),
    alertAgentId: text(raw.alertAgentId),
    executeAsOne: typeof raw.executeAsOne === "boolean" ? raw.executeAsOne : PACKAGES_DEFAULTS.executeAsOne,
  };
}

export interface PackageEntry {
  raw: GitHubRawIssue;
  repository: string;
}

export interface SiblingGroup {
  kind: SiblingKind;
  key: string;
  /** Oldest first. */
  members: PackageEntry[];
}

const SERIES = /^\s*\[([^\]]*?)\s*(\d+)\s*\/\s*(\d+)\s*\]\s*/;

function fold(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Title without the series marker, accents, case, punctuation and repeated spaces. */
export function normalizeTitle(title: string | null | undefined): string {
  return fold((title ?? "").replace(SERIES, ""))
    .replace(/[^\p{L}\p{N}#/._-]+/gu, " ")
    .split(" ")
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "[ia 3/8] ..." → "ia/8"; null without a series marker. */
export function seriesKey(title: string | null | undefined): string | null {
  const match = SERIES.exec(title ?? "");
  if (!match) return null;
  const total = Number(match[3]);
  if (!Number.isFinite(total) || total < 2) return null;
  return `${fold(match[1] ?? "").replace(/\s+/g, " ").trim()}/${total}`;
}

export function entryKey(entry: PackageEntry): string {
  return `${entry.repository.toLowerCase()}#${entry.raw.number}`;
}

/** Open, not a pull request, no parent, and not itself a parent. */
export function isLoose(raw: GitHubRawIssue): boolean {
  if (raw.pull_request) return false;
  if ((raw.state ?? "open") !== "open") return false;
  if (raw.parent_issue_url) return false;
  if ((raw.sub_issues_summary?.total ?? 0) > 0) return false;
  return true;
}

function created(entry: PackageEntry): number {
  const t = Date.parse(entry.raw.created_at ?? "");
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

function oldestFirst(a: PackageEntry, b: PackageEntry): number {
  return created(a) - created(b) || entryKey(a).localeCompare(entryKey(b));
}

/**
 * The evident siblings of `trigger` among `pool` (trigger included), most
 * certain kind first. null when it has none.
 */
export function siblingsOf(trigger: PackageEntry, pool: PackageEntry[], cfg: Pick<PackagesConfig, "batchWindowMinutes" | "batchMinSize">): SiblingGroup | null {
  if (!isLoose(trigger.raw)) return null;
  const loose = pool.filter((e) => isLoose(e.raw));
  if (!loose.some((e) => entryKey(e) === entryKey(trigger))) loose.push(trigger);

  const series = seriesKey(trigger.raw.title);
  if (series) {
    const repo = trigger.repository.toLowerCase();
    const members = loose.filter((e) => e.repository.toLowerCase() === repo && seriesKey(e.raw.title) === series);
    if (members.length >= 2) return { kind: "series", key: `${repo}:${series}`, members: members.sort(oldestFirst).slice(0, MAX_CHILDREN) };
  }

  const title = normalizeTitle(trigger.raw.title);
  if (title.length > 0) {
    const members = loose.filter((e) => normalizeTitle(e.raw.title) === title);
    const repositories = new Set(members.map((e) => e.repository.toLowerCase()));
    if (members.length >= 2 && repositories.size >= 2) return { kind: "title", key: title, members: members.sort(oldestFirst).slice(0, MAX_CHILDREN) };
  }

  const author = trigger.raw.user?.login?.toLowerCase();
  const at = created(trigger);
  if (author && Number.isFinite(at) && cfg.batchWindowMinutes > 0) {
    const window = cfg.batchWindowMinutes * 60_000;
    const members = loose.filter((e) => e.raw.user?.login?.toLowerCase() === author && Math.abs(created(e) - at) <= window);
    if (members.length >= cfg.batchMinSize) return { kind: "batch", key: `${author}@${new Date(at).toISOString().slice(0, 16)}`, members: members.sort(oldestFirst).slice(0, MAX_CHILDREN) };
  }
  return null;
}

/** Title of the parent the connector creates. */
export function parentTitle(group: SiblingGroup): string {
  const first = group.members[0]?.raw.title ?? "";
  if (group.kind === "series") {
    const match = SERIES.exec(first);
    const prefix = (match?.[1] ?? "").trim();
    const rest = first.replace(SERIES, "").trim();
    return `[pacote] [${prefix} 1-${match?.[3] ?? group.members.length}] ${rest}`.trim();
  }
  return `[pacote] ${first}`.trim();
}

const REASONS: Record<SiblingKind, string> = {
  title: "mesmo título em repositórios diferentes",
  series: "mesma série [x n/N]",
  batch: "criadas em lote pelo mesmo autor em poucos minutos",
};

export function reasonOf(kind: SiblingKind): string {
  return REASONS[kind];
}

/** Body of the parent the connector creates. */
export function parentBody(group: SiblingGroup): string {
  const lines = group.members.map((e) => `- ${e.repository}#${e.raw.number} ${e.raw.title ?? ""}`.trimEnd());
  return [
    `Pacote criado pelo conector GitHub Issues (paperclip#311): as issues abaixo entraram soltas (${REASONS[group.kind]}) e são sub-issues desta.`,
    "",
    "## Filhas",
    "",
    ...lines,
    "",
    "## Aceite",
    "",
    "O pacote está entregue quando todas as filhas estiverem entregues.",
  ].join("\n");
}

/** Description of the Manager alert for loose issues that have evident siblings. */
export function alertBody(groups: SiblingGroup[]): string {
  const blocks = groups.map((g) => {
    const lines = g.members.map((e) => `  - ${e.repository}#${e.raw.number} ${e.raw.title ?? ""}`.trimEnd());
    return [`- ${REASONS[g.kind]} (${g.members.length} issues):`, ...lines].join("\n");
  });
  return [
    "Issues soltas entraram numa coluna aberta tendo irmãs evidentes sem mãe (paperclip#311).",
    "Crie a issue-mãe e ponha as irmãs como sub-issues nativas, ou confirme que são independentes.",
    "",
    ...blocks,
  ].join("\n");
}
