import { parseDatabaseReview, type DatabaseReviewConfig } from "./database-review.js";
import type { ImportBody, ReopenPolicy, RoutingRuleKind, RunMode, SyncMode } from "./types.js";
import { parseGovernanceSource, type GovernanceSource } from "./governance.js";
import { parseDesignPolicy, type DesignPolicy } from "./design.js";
import { parseWatchdog, type WatchdogConfig } from "./watchdog.js";
import { parsePackages, type PackagesConfig } from "./packaging.js";
import { parseBacklogPromotion, type BacklogPromotionConfig } from "./backlog-promotion.js";
import { parsePublicationRule, type PublicationRule } from "./board-machine.js";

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

/**
 * Lean admission: what enters the orchestrator and in which order. Tasks that
 * are not admitted stay in GitHub and are tried again on the next poll.
 */
export interface AdmissionConfig {
  /** Most open (todo + in_progress) imported tasks per agent; null = no limit. */
  maxOpenPerAgent: number | null;
  /** Most live imported tasks across all agents; null = no global limit. Deploy and the exclusive agent bypass it. */
  maxWorking: number | null;
  /** Labels or title words, highest priority first; a task takes the rank of its first match. */
  priority: string[];
  /** Agent (name or ID) whose active task stops every new admission to other agents. */
  exclusiveAgent: string | null;
  /**
   * Agents (names or IDs) in priority order, highest first. With
   * stageGate "pipeline" an agent in the list receives a new task only while
   * no agent before it has a live open task or a candidate waiting this poll,
   * so one task runs to the end of the pipeline before the next one starts.
   * With stageGate "priority" the list only orders admission and dispatch:
   * every agent may hold its own task in parallel (#280). Agents outside
   * the list are not gated either way.
   */
  stages: string[];
  /** How admission.stages gates new tasks. Default "pipeline". */
  stageGate: "pipeline" | "priority";
  /**
   * Each poll also wakes idle agents that already hold a todo task, in stage
   * order, so a queue admitted earlier never waits for a GitHub change to
   * move (#280). Default false.
   */
  dispatchOnPoll: boolean;
  /**
   * paperclip#451: priority lane outside maxWorking, highest first (agent
   * names or role keys). One execution at a time; the first is never held.
   * Empty = the default SysAdmin > Manager > CTO.
   */
  priorityLane: string[];
}

export interface RoutingRuleConfig {
  kind: Extract<RoutingRuleKind, "label" | "project_column" | "state" | "user_mapping" | "repository">;
  match: string;
  agentId: string;
  enabled: boolean;
}

/** paperclip#348: "enforce" = the board machine decides; "shadow" = it only logs. */
export type BoardMachineMode = "enforce" | "shadow";

export interface TransitionMappingEntry {
  paperclipStatus: string;
  addLabels: string[];
  removeLabels: string[];
  column: string | null;
  /**
   * Hand-on/hand-off guards (#280): onlyAgents/excludeAgents match the
   * assignee by name, URL key or ID; requireLabels must all be on the GitHub
   * issue; fromColumns lists the project columns the move may start from
   * (null = forward-only along project.columns). Labels and column apply
   * together or not at all. Backlog/Blocked are human columns and are never
   * moved out of, whatever fromColumns says.
   */
  onlyAgents: string[];
  excludeAgents: string[];
  requireLabels: string[];
  fromColumns: string[] | null;
}

export interface WriteBackPolicy {
  postBacklink: boolean;
  postProgressComments: boolean;
  postResultComment: boolean;
  projectStatus: boolean;
  allowPaperclipClosure: boolean;
  transitions: TransitionMappingEntry[];
}

export interface ProjectConfig {
  owner: string;
  ownerType: "organization" | "user";
  number: number;
  statusField: string;
  columns: string[];
  /**
   * When true, an open issue that is not in the project yet but carries a
   * routing label (a label rule or an agent: label) is added to the project
   * in the first open status (e.g. Ready) during poll, so it can be imported
   * in the same cycle. Issues already in the project are never moved by
   * this: Backlog/Blocked (or any other column) stay untouched. Requires a
   * write-capable syncMode. Default false.
   */
  autoAddLabelled: boolean;
  /**
   * agents-brain-community#696: stage label put on an open issue without a
   * stage label when a merged pull request references it (auto-add must be
   * on). Empty turns it off.
   */
  mergedPrStageLabel: string;
}

export type AuthMode = "token" | "connection" | "app";

export interface GitHubConnectorConfig {
  enabled: boolean;
  authMode: AuthMode;
  token: SecretRef | null;
  connectionId: string | null;
  /** GitHub App auth: the App ID, its private key secret and (optional) the installation ID. */
  app: { appId: string | null; installationId: string | null; privateKey: SecretRef | null };
  apiBaseUrl: string;
  webBaseUrl: string;
  host: string;
  owner: string;
  repositories: string[];
  labels: string[];
  project: ProjectConfig | null;
  webhookSecret: SecretRef | null;
  projectId: string | null;
  goalId: string | null;
  paperclipBaseUrl: string | null;
  /**
   * pointer (default): the issue body only tells the agent to read the whole
   * GitHub issue, comments included. full: the legacy copy of the body and of
   * up to maxImportedComments comments.
   */
  importBody: ImportBody;
  maxImportedComments: number;
  /**
   * Project columns (or "open": an open issue outside any column) that create
   * or activate the task: assigned to the delivery agent, todo, and woken.
   * Normalized names.
   */
  openStatuses: string[];
  /** Project columns that reopen a task already done or in review. Normalized names. */
  reopenStatuses: string[];
  routingRules: RoutingRuleConfig[];
  agentLabelPrefix: string;
  /**
   * Labels act like columns (#131): a label rule or an agent: label that picks
   * the agent assigns the task, makes it todo (reopening a finished round) and
   * wakes the agent. Removing or switching the label hands the task to the
   * agent the remaining rules pick.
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
  /**
   * Project statuses that mean a person is working on the task. A task in one of
   * them with a human assignee belongs to that person: it is never imported,
   * assigned, reopened or woken, and a linked task is released.
   */
  humanWorkStatuses: string[];
  /** GitHub logins the agents act as. They are not treated as human assignees. */
  agentLogins: string[];
  admission: AdmissionConfig;
  backlogPromotion: BacklogPromotionConfig;
  allowAutoClose: boolean;
  wakeDebounceSeconds: number;
  reconcileBatchSize: number;
  pollOverlapMinutes: number;
  serviceAccountLogin: string | null;
  writeBack: WriteBackPolicy;
  /**
   * ControleOnline fork (#45): the governance board file that provides the
   * status lists, repositories and admission. null = the panel alone.
   */
  governance: GovernanceSource | null;
  /**
   * Design/UX gate for tasks without UI (#268): the classifier that adds
   * agent:design-ux:design-nao-aplicavel on admission. Optional: absent = defaults.
   */
  design?: DesignPolicy;
  /** DBA stage for database changes (paperclip#416). Optional: absent = defaults. */
  databaseReview?: DatabaseReviewConfig;
  /**
   * ControleOnline fork (#198): stalled-queue and status-drift alerts, with
   * the hours (N) set per instance. Optional: absent = defaults.
   */
  watchdog?: WatchdogConfig;
  /**
   * ControleOnline fork (#311): loose issues with evident siblings are grouped
   * under a parent issue. Optional: absent = defaults.
   */
  packages?: PackagesConfig;
  /**
   * paperclip#348: settings of the pure board decision machine. The
   * publication rule in force, with its explicit expiry, and the mode:
   * "enforce" (default) makes the machine the authority for the Working
   * ceiling and for every hand-on/hand-off column; "shadow" only logs it
   * (rollback switch).
   */
  boardMachine?: { publication: PublicationRule; mode: BoardMachineMode };
  /**
   * paperclip#362: minutes a live task (in_progress, in_review, blocked) may
   * go without real activity (run, comment, status or label change; never the
   * plugin's own writes) before its card goes to Blocked and frees its slot.
   * 0 = off. Optional: absent = 120.
   */
  stallMinutes?: number;
}

export interface ParsedConfig {
  config: GitHubConnectorConfig;
  errors: string[];
  warnings: string[];
}

const SYNC_MODES: SyncMode[] = ["import_only", "export_only", "bidirectional", "observer", "disabled"];
const RUN_MODES: RunMode[] = ["paperclip_controlled", "symphony_compatible", "external_observer"];
const RULE_KINDS: RoutingRuleConfig["kind"][] = ["label", "project_column", "state", "user_mapping", "repository"];
const NAME = /^[A-Za-z0-9_.-]+$/;

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A numeric ID typed as text or number in the panel. */
function idStr(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return optStr(value);
}

export function optStr(value: unknown): string | null {
  const v = str(value);
  return v.length > 0 ? v : null;
}

function parseAdmission(value: unknown): AdmissionConfig {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const max = raw.maxOpenPerAgent;
  const maxWorking = raw.maxWorking;
  return {
    maxOpenPerAgent: typeof max === "number" && Number.isInteger(max) && max > 0 ? max : null,
    maxWorking: typeof maxWorking === "number" && Number.isInteger(maxWorking) && maxWorking > 0 ? maxWorking : null,
    priority: strings(raw.priority).map(normalizeName),
    exclusiveAgent: optStr(raw.exclusiveAgent),
    stages: strings(raw.stages),
    stageGate: raw.stageGate === "priority" ? "priority" : "pipeline",
    dispatchOnPoll: raw.dispatchOnPoll === true,
    priorityLane: strings(raw.priorityLane),
  };
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** paperclip#362: default of stallMinutes (the owner's 2 hours). */
export const DEFAULT_STALL_MINUTES = 120;

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v));
}

export function strings(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(list.map(str).filter((v) => v.length > 0))];
}

export function isSecretRef(value: unknown): value is SecretRef {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (value as { type?: unknown }).type === "secret_ref"
    && typeof (value as { secretId?: unknown }).secretId === "string";
}

export function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function parseApiBase(raw: string, errors: string[]): { apiBaseUrl: string; webBaseUrl: string; host: string } {
  const value = raw || "https://api.github.com";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") errors.push("apiBaseUrl must use https");
    const apiBaseUrl = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
    const host = url.host.toLowerCase();
    const webHost = host === "api.github.com" ? "github.com" : host;
    return { apiBaseUrl, webBaseUrl: `https://${webHost}`, host: webHost };
  } catch {
    errors.push("apiBaseUrl is not a valid URL");
    return { apiBaseUrl: "https://api.github.com", webBaseUrl: "https://github.com", host: "github.com" };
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

/** The key that matches an open issue outside any project column. */
export const OPEN_ISSUE_KEY = "open";

/**
 * The status lists of the panel. A list left empty falls back to the legacy
 * stateMapping, migrated on load: its "active" entries open a task (and, as
 * before, an issue outside any column opens one unless "open" was mapped to
 * another category). With neither, an open issue outside any column and every
 * candidate column open a task.
 */
function statusLists(
  input: Record<string, unknown>,
  project: ProjectConfig | null,
  warnings: string[],
): { open: string[]; reopen: string[] } {
  const reopen = strings(input.reopenStatuses).map(normalizeName);
  const explicit = strings(input.openStatuses).map(normalizeName);
  if (explicit.length > 0) return { open: explicit, reopen };
  const legacy = records(input.stateMapping)
    .map((entry) => ({ status: normalizeName(str(entry.status)), category: str(entry.category) }))
    .filter((entry) => entry.status.length > 0);
  if (legacy.length > 0) {
    const open = legacy.filter((entry) => entry.category === "active").map((entry) => entry.status);
    if (!legacy.some((entry) => entry.status === OPEN_ISSUE_KEY)) open.push(OPEN_ISSUE_KEY);
    const unique = [...new Set(open.filter((status) => status !== "closed"))];
    warnings.push(`stateMapping is deprecated and was migrated: "Status that open a task" = ${unique.join(", ") || "(none)"}. Save the settings with the status lists to drop it.`);
    return { open: unique, reopen };
  }
  return { open: [...new Set([...(project?.columns ?? []).map(normalizeName), OPEN_ISSUE_KEY])], reopen };
}

export function parseConfig(raw: Record<string, unknown> | null | undefined): ParsedConfig {
  const input = raw ?? {};
  const errors: string[] = [];
  const warnings: string[] = [];
  const { apiBaseUrl, webBaseUrl, host } = parseApiBase(str(input.apiBaseUrl), errors);
  const writeBackRaw = obj(input.writeBack);
  const routingRaw = obj(input.routing);
  const projectRaw = obj(input.project);
  const owner = str(input.owner);

  const repositories: string[] = [];
  for (const entry of strings(input.repositories)) {
    const full = entry.includes("/") ? entry : `${owner}/${entry}`;
    const [repoOwner, repoName, extra] = full.split("/");
    if (!repoOwner || !repoName || extra !== undefined || !NAME.test(repoOwner) || !NAME.test(repoName)) {
      warnings.push(`Ignored invalid repository "${entry}"`);
      continue;
    }
    if (normalizeName(repoOwner) !== normalizeName(owner)) {
      warnings.push(`Ignored repository "${entry}" outside owner ${owner}`);
      continue;
    }
    repositories.push(`${repoOwner}/${repoName}`);
  }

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

  const transitions: TransitionMappingEntry[] = [];
  for (const entry of records(writeBackRaw.transitions)) {
    const paperclipStatus = str(entry.paperclipStatus);
    if (!paperclipStatus) continue;
    const fromColumns = strings(entry.fromColumns);
    const t = {
      paperclipStatus,
      addLabels: strings(entry.addLabels),
      removeLabels: strings(entry.removeLabels),
      column: optStr(entry.column),
      onlyAgents: strings(entry.onlyAgents),
      excludeAgents: strings(entry.excludeAgents),
      requireLabels: strings(entry.requireLabels).map(normalizeName),
      fromColumns: fromColumns.length > 0 ? fromColumns : null,
    };
    if (t.addLabels.length === 0 && t.removeLabels.length === 0 && !t.column) continue;
    transitions.push(t);
  }

  const projectNumber = num(projectRaw.number, 0, 0, 1_000_000);
  const projectOwner = str(projectRaw.owner) || owner;
  const project: ProjectConfig | null = projectNumber > 0
    ? {
      owner: projectOwner,
      ownerType: pick(projectRaw.ownerType, ["organization", "user"] as const, "organization"),
      number: projectNumber,
      statusField: str(projectRaw.statusField) || "Status",
      columns: strings(projectRaw.columns),
      autoAddLabelled: bool(projectRaw.autoAddLabelled, false),
      mergedPrStageLabel: typeof projectRaw.mergedPrStageLabel === "string" ? normalizeName(projectRaw.mergedPrStageLabel) : "agent:qa",
    }
    : null;

  const statuses = statusLists(input, project, warnings);

  const config: GitHubConnectorConfig = {
    enabled: bool(input.enabled, false),
    authMode: pick(input.authMode, ["token", "connection", "app"] as const, "token"),
    token: isSecretRef(input.token) ? input.token : null,
    connectionId: optStr(input.connectionId),
    app: {
      appId: idStr(input.appId),
      installationId: idStr(input.appInstallationId),
      privateKey: isSecretRef(input.appPrivateKey) ? input.appPrivateKey : null,
    },
    apiBaseUrl,
    webBaseUrl,
    host,
    owner,
    repositories,
    labels: strings(input.labels),
    project,
    webhookSecret: isSecretRef(input.webhookSecret) ? input.webhookSecret : null,
    projectId: optStr(input.projectId),
    goalId: optStr(input.goalId),
    paperclipBaseUrl: optStr(input.paperclipBaseUrl)?.replace(/\/+$/, "") ?? null,
    importBody: pick(input.importBody, ["pointer", "full"] as const, "pointer"),
    maxImportedComments: num(input.maxImportedComments, 20, 0, 100),
    openStatuses: statuses.open,
    reopenStatuses: statuses.reopen,
    routingRules,
    agentLabelPrefix: typeof routingRaw.agentLabelPrefix === "string" ? normalizeName(routingRaw.agentLabelPrefix) : "agent:",
    labelsWake: bool(routingRaw.labelsWake, true),
    defaultAgentId: optStr(routingRaw.defaultAgentId),
    triageAgentId: optStr(routingRaw.triageAgentId),
    deliveryAgent: deliveryAgent(routingRaw),
    reviewerAgent: optStr(routingRaw.reviewerAgent),
    syncMode: pick(input.syncMode, SYNC_MODES, "import_only"),
    runMode: pick(input.runMode, RUN_MODES, "symphony_compatible"),
    reopenPolicy: pick(input.reopenPolicy, ["reopen", "follow_up"] as const, "reopen"),
    wakeOnExternalComment: bool(input.wakeOnExternalComment, true),
    reopenOnExternalComment: bool(input.reopenOnExternalComment, true),
    humanWorkStatuses: input.humanWorkStatuses === undefined ? ["working"] : strings(input.humanWorkStatuses).map(normalizeName),
    agentLogins: strings(input.agentLogins).map(normalizeName),
    admission: parseAdmission(input.admission),
    backlogPromotion: parseBacklogPromotion(input.backlogPromotion, owner),
    allowAutoClose: bool(input.allowAutoClose, false),
    wakeDebounceSeconds: num(input.wakeDebounceSeconds, 60, 0, 3600),
    reconcileBatchSize: num(input.reconcileBatchSize, 25, 1, 100),
    pollOverlapMinutes: num(input.pollOverlapMinutes, 5, 1, 1440),
    serviceAccountLogin: optStr(input.serviceAccountLogin),
    writeBack: {
      postBacklink: bool(writeBackRaw.postBacklink, true),
      postProgressComments: bool(writeBackRaw.postProgressComments, true),
      postResultComment: bool(writeBackRaw.postResultComment, true),
      projectStatus: bool(writeBackRaw.projectStatus, true),
      allowPaperclipClosure: bool(writeBackRaw.allowPaperclipClosure, false),
      transitions,
    },
    governance: parseGovernanceSource(input.governance, owner, warnings),
    design: parseDesignPolicy(input.design),
    databaseReview: parseDatabaseReview(input.databaseReview),
    watchdog: parseWatchdog(input.watchdog),
    packages: parsePackages(input.packages),
    boardMachine: {
      publication: parsePublicationRule(obj(input.boardMachine).publication),
      mode: obj(input.boardMachine).mode === "shadow" ? "shadow" : "enforce",
    },
    stallMinutes: num(input.stallMinutes, DEFAULT_STALL_MINUTES, 0, 7 * 24 * 60),
  };

  const rawAdmission = obj(input.admission);
  if (rawAdmission.maxWorking !== undefined && rawAdmission.maxWorking !== null && rawAdmission.maxWorking !== "") {
    const value = rawAdmission.maxWorking;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 50) {
      errors.push("admission.maxWorking (Simultaneous tasks) must be an integer from 1 to 50, or empty for no global limit");
    }
  }
  if (config.enabled) {
    if (!config.owner || !NAME.test(config.owner)) errors.push("owner (GitHub organization or user) is required");
    if (config.authMode === "token" && !config.token) errors.push("token must reference the company secret that holds a GitHub token");
    if (config.authMode === "connection" && !config.connectionId) errors.push("connectionId is required for connection auth");
    if (config.authMode === "app") {
      if (!config.app.appId || !/^\d+$/.test(config.app.appId)) errors.push("appId (the numeric GitHub App ID) is required for app auth");
      if (!config.app.privateKey) errors.push("appPrivateKey must reference the company secret that holds the GitHub App private key (.pem)");
      if (config.app.installationId && !/^\d+$/.test(config.app.installationId)) errors.push("appInstallationId must be numeric");
    }
    if (!config.deliveryAgent && !config.defaultAgentId && !config.triageAgentId) {
      errors.push("routing.deliveryAgent is required so every import has an assignee");
    }
    if (config.labels.length === 0 && !config.project?.columns.length) {
      warnings.push("No labels or project columns filter the candidates: every open issue of the selected repositories is imported");
    }
  }
  return { config, errors, warnings };
}

export function outboundAllowed(config: GitHubConnectorConfig): boolean {
  return config.syncMode === "bidirectional" || config.syncMode === "export_only";
}

export function inboundAllowed(config: GitHubConnectorConfig): boolean {
  return config.syncMode === "bidirectional" || config.syncMode === "import_only" || config.syncMode === "observer";
}

export function connectorInstanceId(companyId: string, config: Pick<GitHubConnectorConfig, "host" | "owner">): string {
  return `github:${config.host}:${normalizeName(config.owner)}:${companyId}`;
}
