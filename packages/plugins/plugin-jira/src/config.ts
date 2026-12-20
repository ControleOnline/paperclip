import type { ImportBody, ReopenPolicy, RoutingRuleKind, RunMode, SyncMode } from "./types.js";

export interface SecretRef {
  type: "secret_ref";
  secretId: string;
  version?: number | "latest";
}

/** Legacy category mapping, read only to migrate it into the status lists. */
export interface StateMappingEntry {
  status: string;
  category: string;
}

export interface RoutingRuleConfig {
  kind: Exclude<RoutingRuleKind, "default_route" | "triage_fallback" | "comment_command">;
  match: string;
  field: string | null;
  agentId: string;
  enabled: boolean;
}

export interface TransitionMappingEntry {
  paperclipStatus: string;
  transition: string;
}

export interface WriteBackPolicy {
  postBacklink: boolean;
  postProgressComments: boolean;
  postResultComment: boolean;
  projectStatus: boolean;
  allowPaperclipClosure: boolean;
  /** Jira statuses (name or ID, normalized) the connector never transitions out of. */
  protectedStatuses: string[];
  transitions: TransitionMappingEntry[];
}

export type AuthMode = "oauth_connection" | "basic";

export interface JiraConnectorConfig {
  enabled: boolean;
  authMode: AuthMode;
  siteUrl: string;
  siteHost: string;
  cloudId: string | null;
  oauthAccessToken: SecretRef | null;
  email: string;
  apiToken: SecretRef | null;
  webhookSecret: SecretRef | null;
  jql: string;
  projectId: string | null;
  goalId: string | null;
  paperclipBaseUrl: string | null;
  acceptanceCriteriaField: string | null;
  /**
   * pointer (default): the issue body only tells the agent to read the whole
   * Jira task, comments included. full: the legacy copy of the description
   * and of up to maxImportedComments comments.
   */
  importBody: ImportBody;
  maxImportedComments: number;
  /**
   * Jira statuses (name or ID) that create or activate the task: assigned to
   * the delivery agent, todo, and woken. Empty: statuses of Jira's In Progress
   * category. Normalized.
   */
  openStatuses: string[];
  /** Jira statuses (name or ID) that reopen a task already done or in review. Normalized. */
  reopenStatuses: string[];
  routingRules: RoutingRuleConfig[];
  /**
   * Labels act like statuses (#131): a label rule that picks the agent assigns
   * the task, makes it todo (reopening a finished round) and wakes the agent.
   * Removing or switching the label hands the task to the agent the remaining
   * rules pick. Off by default: boards that route by status keep their flow.
   */
  labelsWake: boolean;
  defaultAgentId: string | null;
  triageAgentId: string | null;
  /** Agent (name, URL key, or ID) that receives imported tasks no rule routes elsewhere. */
  deliveryAgent: string | null;
  /** Agent (name, URL key, or ID) that reviews imported tasks; it never executes them. */
  reviewerAgent: string | null;
  syncMode: SyncMode;
  runMode: RunMode;
  reopenPolicy: ReopenPolicy;
  wakeOnExternalComment: boolean;
  /** A new human comment reopens an issue that is done or in review. */
  reopenOnExternalComment: boolean;
  allowAutoClose: boolean;
  wakeDebounceSeconds: number;
  reconcileBatchSize: number;
  pollOverlapMinutes: number;
  serviceAccountId: string | null;
  writeBack: WriteBackPolicy;
}

export interface ParsedConfig {
  config: JiraConnectorConfig;
  errors: string[];
  warnings: string[];
}

const SYNC_MODES: SyncMode[] = ["import_only", "export_only", "bidirectional", "observer", "disabled"];
const RUN_MODES: RunMode[] = ["paperclip_controlled", "symphony_compatible", "external_observer"];
const RULE_KINDS: RoutingRuleConfig["kind"][] = ["custom_field", "label", "state_lane", "user_mapping"];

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

function strings(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(list.map(str).filter((v) => v.length > 0).map((v) => v.toLowerCase()))];
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v));
}

export function isSecretRef(value: unknown): value is SecretRef {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (value as { type?: unknown }).type === "secret_ref"
    && typeof (value as { secretId?: unknown }).secretId === "string";
}

export function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function parseSiteUrl(raw: string, errors: string[]): { siteUrl: string; siteHost: string } {
  if (!raw) return { siteUrl: "", siteHost: "" };
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") errors.push("siteUrl must use https");
    return { siteUrl: `${url.protocol}//${url.host}`, siteHost: url.host.toLowerCase() };
  } catch {
    errors.push("siteUrl is not a valid URL");
    return { siteUrl: "", siteHost: "" };
  }
}

export const DEFAULT_DELIVERY_AGENT = "Developer";

/**
 * The panel's delivery agent wins; a legacy defaultAgentId is kept when the
 * panel leaves it empty; with neither, tasks go to the "Developer" agent.
 */
function deliveryAgent(routingRaw: Record<string, unknown>): string | null {
  const configured = optStr(routingRaw.deliveryAgent);
  if (configured) return configured;
  return optStr(routingRaw.defaultAgentId) ? null : DEFAULT_DELIVERY_AGENT;
}

/**
 * The status lists of the panel. An open list left empty falls back to the
 * legacy stateMapping, migrated on load: its "active" entries open a task.
 */
function statusLists(input: Record<string, unknown>, warnings: string[]): { open: string[]; reopen: string[] } {
  const reopen = strings(input.reopenStatuses);
  const explicit = strings(input.openStatuses);
  if (explicit.length > 0) return { open: explicit, reopen };
  const legacy = records(input.stateMapping);
  if (legacy.length === 0) return { open: [], reopen };
  const open = [...new Set(legacy.filter((entry) => entry.category === "active").map((entry) => normalizeName(str(entry.status))).filter(Boolean))];
  warnings.push(`stateMapping is deprecated and was migrated: "Status that open a task" = ${open.join(", ") || "(none)"}. Save the settings with the status lists to drop it.`);
  return { open, reopen };
}

export function parseConfig(raw: Record<string, unknown> | null | undefined): ParsedConfig {
  const input = raw ?? {};
  const errors: string[] = [];
  const warnings: string[] = [];
  const { siteUrl, siteHost } = parseSiteUrl(str(input.siteUrl), errors);
  const writeBackRaw = (typeof input.writeBack === "object" && input.writeBack !== null ? input.writeBack : {}) as Record<string, unknown>;
  const routingRaw = (typeof input.routing === "object" && input.routing !== null ? input.routing : {}) as Record<string, unknown>;

  const routingRules: RoutingRuleConfig[] = [];
  for (const entry of records(routingRaw.rules)) {
    const kind = entry.kind as RoutingRuleConfig["kind"];
    const match = str(entry.match);
    const agentId = str(entry.agentId);
    if (!RULE_KINDS.includes(kind) || !match || !agentId) {
      warnings.push(`Ignored invalid routing rule "${String(entry.kind)}:${match}"`);
      continue;
    }
    if (kind === "custom_field" && !optStr(entry.field)) {
      warnings.push(`Ignored custom_field routing rule without field for "${match}"`);
      continue;
    }
    routingRules.push({ kind, match, field: optStr(entry.field), agentId, enabled: bool(entry.enabled, true) });
  }

  const transitions: TransitionMappingEntry[] = [];
  for (const entry of records(writeBackRaw.transitions)) {
    const paperclipStatus = str(entry.paperclipStatus);
    const transition = str(entry.transition);
    if (!paperclipStatus || !transition) continue;
    transitions.push({ paperclipStatus, transition });
  }

  const statuses = statusLists(input, warnings);

  const config: JiraConnectorConfig = {
    enabled: bool(input.enabled, false),
    authMode: pick(input.authMode, ["oauth_connection", "basic"] as const, "oauth_connection"),
    siteUrl,
    siteHost,
    cloudId: optStr(input.cloudId),
    oauthAccessToken: isSecretRef(input.oauthAccessToken) ? input.oauthAccessToken : null,
    email: str(input.email),
    apiToken: isSecretRef(input.apiToken) ? input.apiToken : null,
    webhookSecret: isSecretRef(input.webhookSecret) ? input.webhookSecret : null,
    jql: str(input.jql),
    projectId: optStr(input.projectId),
    goalId: optStr(input.goalId),
    paperclipBaseUrl: optStr(input.paperclipBaseUrl)?.replace(/\/+$/, "") ?? null,
    acceptanceCriteriaField: optStr(input.acceptanceCriteriaField),
    importBody: pick(input.importBody, ["pointer", "full"] as const, "pointer"),
    maxImportedComments: num(input.maxImportedComments, 20, 0, 100),
    openStatuses: statuses.open,
    reopenStatuses: statuses.reopen,
    routingRules,
    labelsWake: bool(routingRaw.labelsWake, false),
    defaultAgentId: optStr(routingRaw.defaultAgentId),
    triageAgentId: optStr(routingRaw.triageAgentId),
    deliveryAgent: deliveryAgent(routingRaw),
    reviewerAgent: optStr(routingRaw.reviewerAgent),
    syncMode: pick(input.syncMode, SYNC_MODES, "import_only"),
    runMode: pick(input.runMode, RUN_MODES, "symphony_compatible"),
    reopenPolicy: pick(input.reopenPolicy, ["reopen"] as const, "reopen"), // legacy follow_up coerces to reopen (#278)
    wakeOnExternalComment: bool(input.wakeOnExternalComment, true),
    reopenOnExternalComment: bool(input.reopenOnExternalComment, true),
    allowAutoClose: bool(input.allowAutoClose, false),
    wakeDebounceSeconds: num(input.wakeDebounceSeconds, 60, 0, 3600),
    reconcileBatchSize: num(input.reconcileBatchSize, 25, 1, 100),
    pollOverlapMinutes: num(input.pollOverlapMinutes, 5, 1, 1440),
    serviceAccountId: optStr(input.serviceAccountId),
    writeBack: {
      postBacklink: bool(writeBackRaw.postBacklink, true),
      postProgressComments: bool(writeBackRaw.postProgressComments, true),
      postResultComment: bool(writeBackRaw.postResultComment, true),
      projectStatus: bool(writeBackRaw.projectStatus, true),
      allowPaperclipClosure: bool(writeBackRaw.allowPaperclipClosure, false),
      protectedStatuses: strings(writeBackRaw.protectedStatuses),
      transitions,
    },
  };

  if (config.enabled) {
    if (!config.siteUrl) errors.push("siteUrl is required");
    if (config.authMode === "oauth_connection" && !config.oauthAccessToken) {
      errors.push("oauthAccessToken must reference the company secret that holds the Jira connection OAuth access token");
    }
    if (config.authMode === "basic" && !config.email) errors.push("email is required for basic auth");
    if (config.authMode === "basic" && !config.apiToken) errors.push("apiToken must be a Paperclip secret reference for basic auth");
    if (!config.jql) errors.push("jql is required");
    if (!config.deliveryAgent && !config.defaultAgentId && !config.triageAgentId) {
      errors.push("routing.deliveryAgent is required so every import has an assignee");
    }
  }
  if (config.openStatuses.length === 0) {
    warnings.push("\"Status that open a task\" is empty: statuses of Jira's In Progress category open a task");
  }
  return { config, errors, warnings };
}

export function outboundAllowed(config: JiraConnectorConfig): boolean {
  return config.syncMode === "bidirectional" || config.syncMode === "export_only";
}

export function inboundAllowed(config: JiraConnectorConfig): boolean {
  return config.syncMode === "bidirectional" || config.syncMode === "import_only" || config.syncMode === "observer";
}

export function connectorInstanceId(companyId: string, config: JiraConnectorConfig): string {
  return `jira:${config.siteHost}:${companyId}`;
}
