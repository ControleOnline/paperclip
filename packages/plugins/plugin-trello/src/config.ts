import { trimTrailingSlashes } from "./trello-client.js";
import type { ImportBody, ReopenPolicy, SyncMode } from "./types.js";

export interface SecretRef {
  type: "secret_ref";
  secretId: string;
  version?: number | "latest";
}

export interface RoutingRuleConfig {
  /** label: card label name. list: list name or ID. member: Trello username or member ID. */
  kind: "label" | "list" | "member";
  match: string;
  agentId: string;
  enabled: boolean;
}

export interface ListMappingEntry {
  paperclipStatus: string;
  /** Trello list name or list ID. */
  list: string;
}

export interface WriteBackPolicy {
  postBacklink: boolean;
  postProgressComments: boolean;
  postResultComment: boolean;
  moveCards: boolean;
  lists: ListMappingEntry[];
}

export interface TrelloConnectorConfig {
  enabled: boolean;
  apiKey: SecretRef | null;
  apiToken: SecretRef | null;
  /** Board ID or short link, as typed or taken from a board URL. */
  board: string;
  /** Lists (names or IDs, normalized) whose cards open a Paperclip task. */
  openStatuses: string[];
  /** Lists (names or IDs, normalized) that reopen a finished task. */
  reopenStatuses: string[];
  projectId: string | null;
  goalId: string | null;
  paperclipBaseUrl: string | null;
  /**
   * pointer (default): the issue body only tells the agent to read the whole
   * Trello card, comments included. full: the legacy copy of the description
   * and of up to maxImportedComments comments.
   */
  importBody: ImportBody;
  maxImportedComments: number;
  routingRules: RoutingRuleConfig[];
  /**
   * Labels act like lists (#131): a label rule (or a pc:agent label) that picks
   * the agent assigns the task, makes it todo (reopening a finished round) and
   * wakes the agent. Removing or switching the label hands the task to the
   * agent the remaining rules pick. Off by default: boards that route by list
   * keep their flow.
   */
  labelsWake: boolean;
  defaultAgentId: string | null;
  triageAgentId: string | null;
  deliveryAgent: string | null;
  reviewerAgent: string | null;
  syncMode: SyncMode;
  reopenPolicy: ReopenPolicy;
  wakeOnExternalComment: boolean;
  /** A new human comment reopens an issue that is done or in review. */
  reopenOnExternalComment: boolean;
  wakeDebounceSeconds: number;
  reconcileBatchSize: number;
  pollOverlapMinutes: number;
  writeBack: WriteBackPolicy;
}

export interface ParsedConfig {
  config: TrelloConnectorConfig;
  errors: string[];
  warnings: string[];
}

export const DEFAULT_OPEN_STATUSES = ["Ready"];
export const DEFAULT_REOPEN_STATUSES = ["Deploy"];
export const DEFAULT_DELIVERY_AGENT = "Developer";
const RULE_KINDS: RoutingRuleConfig["kind"][] = ["label", "list", "member"];
const PAPERCLIP_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"];

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function optStr(value: unknown): string | null {
  const v = str(value);
  return v.length > 0 ? v : null;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v));
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function isSecretRef(value: unknown): value is SecretRef {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (value as { type?: unknown }).type === "secret_ref"
    && typeof (value as { secretId?: unknown }).secretId === "string";
}

export function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

/** A list of status (list) names; a missing key falls back to the default, an explicit empty list stays empty. */
function statusList(value: unknown, fallback: string[]): string[] {
  if (value === undefined || value === null) return fallback.map(normalizeName);
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(raw.map(str).filter(Boolean).map(normalizeName))];
}

/** Accepts a board ID, a short link, or a board URL (https://trello.com/b/<shortLink>/<name>). */
export function parseBoard(raw: string, errors: string[]): string {
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const match = /^\/b\/([A-Za-z0-9]+)/.exec(url.pathname);
      if (match?.[1]) return match[1];
    } catch {
      // reported below
    }
    errors.push("board must be a board ID, a short link, or a board URL like https://trello.com/b/<shortLink>/<name>");
    return "";
  }
  if (!/^[A-Za-z0-9]+$/.test(raw)) {
    errors.push("board must be a board ID, a short link, or a board URL");
    return "";
  }
  return raw;
}

function trimOrNull(value: string | null): string | null {
  return value ? trimTrailingSlashes(value) || null : null;
}

function deliveryAgent(routingRaw: Record<string, unknown>): string | null {
  const configured = optStr(routingRaw.deliveryAgent);
  if (configured) return configured;
  return optStr(routingRaw.defaultAgentId) ? null : DEFAULT_DELIVERY_AGENT;
}

export function parseConfig(raw: Record<string, unknown> | null | undefined): ParsedConfig {
  const input = raw ?? {};
  const errors: string[] = [];
  const warnings: string[] = [];
  const routingRaw = object(input.routing);
  const writeBackRaw = object(input.writeBack);

  const routingRules: RoutingRuleConfig[] = [];
  for (const entry of records(routingRaw.rules)) {
    const kind = entry.kind as RoutingRuleConfig["kind"];
    const match = str(entry.match);
    const agentId = str(entry.agentId);
    if (!RULE_KINDS.includes(kind) || !match || !agentId) {
      warnings.push(`Ignored invalid routing rule "${String(entry.kind)}:${match}"`);
      continue;
    }
    routingRules.push({ kind, match, agentId, enabled: bool(entry.enabled, true) });
  }

  const lists: ListMappingEntry[] = [];
  for (const entry of records(writeBackRaw.lists)) {
    const paperclipStatus = str(entry.paperclipStatus);
    const list = str(entry.list);
    if (!PAPERCLIP_STATUSES.includes(paperclipStatus) || !list) {
      warnings.push(`Ignored invalid writeBack.lists entry "${paperclipStatus} → ${list}"`);
      continue;
    }
    lists.push({ paperclipStatus, list });
  }

  const config: TrelloConnectorConfig = {
    enabled: bool(input.enabled, false),
    apiKey: isSecretRef(input.apiKey) ? input.apiKey : null,
    apiToken: isSecretRef(input.apiToken) ? input.apiToken : null,
    board: parseBoard(str(input.board), errors),
    openStatuses: statusList(input.openStatuses, DEFAULT_OPEN_STATUSES),
    reopenStatuses: statusList(input.reopenStatuses, DEFAULT_REOPEN_STATUSES),
    projectId: optStr(input.projectId),
    goalId: optStr(input.goalId),
    paperclipBaseUrl: trimOrNull(optStr(input.paperclipBaseUrl)),
    importBody: pick(input.importBody, ["pointer", "full"] as const, "pointer"),
    maxImportedComments: num(input.maxImportedComments, 20, 0, 100),
    routingRules,
    labelsWake: bool(routingRaw.labelsWake, false),
    defaultAgentId: optStr(routingRaw.defaultAgentId),
    triageAgentId: optStr(routingRaw.triageAgentId),
    deliveryAgent: deliveryAgent(routingRaw),
    reviewerAgent: optStr(routingRaw.reviewerAgent),
    syncMode: pick(input.syncMode, ["import_only", "bidirectional"] as const, "bidirectional"),
    reopenPolicy: pick(input.reopenPolicy, ["reopen"] as const, "reopen"), // legacy follow_up coerces to reopen (#278)
    wakeOnExternalComment: bool(input.wakeOnExternalComment, true),
    reopenOnExternalComment: bool(input.reopenOnExternalComment, true),
    wakeDebounceSeconds: num(input.wakeDebounceSeconds, 60, 0, 3600),
    reconcileBatchSize: num(input.reconcileBatchSize, 25, 1, 100),
    pollOverlapMinutes: num(input.pollOverlapMinutes, 5, 1, 1440),
    writeBack: {
      postBacklink: bool(writeBackRaw.postBacklink, true),
      postProgressComments: bool(writeBackRaw.postProgressComments, true),
      postResultComment: bool(writeBackRaw.postResultComment, true),
      moveCards: bool(writeBackRaw.moveCards, true),
      lists,
    },
  };

  if (input.apiKey !== undefined && input.apiKey !== null && input.apiKey !== "" && !config.apiKey) {
    errors.push("apiKey must be a Paperclip secret reference, never the key itself");
  }
  if (input.apiToken !== undefined && input.apiToken !== null && input.apiToken !== "" && !config.apiToken) {
    errors.push("apiToken must be a Paperclip secret reference, never the token itself");
  }
  if (config.enabled) {
    if (!config.apiKey) errors.push("apiKey must reference the company secret that holds the Trello API key");
    if (!config.apiToken) errors.push("apiToken must reference the company secret that holds the Trello API token");
    if (!config.board) errors.push("board is required");
    if (config.openStatuses.length === 0) errors.push("openStatuses needs at least one Trello list");
    if (!config.deliveryAgent && !config.defaultAgentId && !config.triageAgentId) {
      errors.push("routing.deliveryAgent is required so every import has an assignee");
    }
  }
  const overlap = config.openStatuses.filter((s) => config.reopenStatuses.includes(s));
  if (overlap.length > 0) warnings.push(`Lists in both openStatuses and reopenStatuses: ${overlap.join(", ")}`);
  if (config.syncMode === "bidirectional" && config.writeBack.moveCards && config.writeBack.lists.length === 0) {
    warnings.push("writeBack.lists is empty: Paperclip status changes do not move Trello cards");
  }
  return { config, errors, warnings };
}

export function outboundAllowed(config: TrelloConnectorConfig): boolean {
  return config.syncMode === "bidirectional";
}

export function connectorInstanceId(companyId: string, config: Pick<TrelloConnectorConfig, "board">): string {
  return `trello:${config.board}:${companyId}`;
}
