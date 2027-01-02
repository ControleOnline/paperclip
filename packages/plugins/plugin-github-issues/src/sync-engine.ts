import { randomUUID } from "node:crypto";
import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { promoteBacklog, type PromotionHost } from "./backlog-promotion.js";
import { completeAdmittedPackages, deliveredParentComplete } from "./package-completion.js";
import { DOCUMENTED_LABEL, MANAGER_LABEL, PRODUCTION_LABEL as CLOSURE_PRODUCTION_LABEL, needsManagerMark } from "./manager-closure.js";
import { connectorInstanceId, DEFAULT_STALL_MINUTES, inboundAllowed, normalizeName, outboundAllowed, type GitHubConnectorConfig, type ProjectConfig } from "./config.js";
import { GitHubError, type GitHubClient, type GitHubRawIssue, type ProjectItemState, type ProjectMeta } from "./github-client.js";
import { humanOwner, linkedHumanOwner, recordSeenHumans, releaseToHuman, resumeFromHuman, type OwnershipPort } from "./human-ownership.js";
import { HealthStore, LinkStore, recordError, transitionLink } from "./link-store.js";
import { normalizeComment, normalizeIssue, repositoryOf, toPaperclipPriority } from "./normalize.js";
import { OutboundEngine, issueLabel } from "./outbound.js";
import { developerDelivered, findAgentByName, findAgentForLabelName, hash, isAgentUnavailable, parseCommand, repositoryMatches, resolveDeliveryAgent, resolveReviewer, resolveRoute, type CommentCommand, type RoutableAgent, type RoutingDecision } from "./routing.js";
import { UNTRUSTED_NOTICE, hasSyncMarker, renderComment, renderNewComments, renderPacket, renderPointer, renderRejection, renderTitle } from "./task-packet.js";
import type { ConnectorHealth, ConflictEntry, ExternalComment, ExternalTask, TaskLink } from "./types.js";
import { PROVIDER_KEY } from "./types.js";
import type { WebhookHint } from "./webhook.js";
import { PackageGrouper } from "./package-grouper.js";
import { mergedPrRefs } from "./merged-pr-refs.js";
import {
  DATABASE_ACCEPTED_LABEL,
  DATABASE_REVIEW_DEFAULTS,
  DATABASE_STAGE_LABEL,
  databaseFiles,
  databaseFingerprint,
  databaseReviewStep,
  isReleaseBranch,
  pullRequestIssues,
  stagesAfterDatabase,
  type DatabaseReviewRecord,
} from "./database-review.js";
import { entryKey, isLoose, siblingsOf } from "./packaging.js";
import { englishFlowLabel } from "./english-labels.js";
import { deliveryGates, designPolicyOf, shouldLabelNotApplicable, withDesignLabel, type DesignDecision, LEGACY_DESIGN_NOT_APPLICABLE_LABEL } from "./design.js";
import { activityFingerprint, advanceActivityClock, agentRoles, boardConfigFromConnector, boardStateFromRead, boardTask, isExecutionHeld, lastRealCommentAt, shadowReport, type ActivityClock } from "./board-shadow.js";
import { addEdge, inheritedRanks, parseDependencyRefs, refKey, type BlockingEdges, type IssueRef } from "./dependency-priority.js";
import { BOARD_COLUMNS, decideBoard, gateReviewOfPerson, gatesComplete, inReviewWithoutGates, isDocumentationRole, laneExecuting, laneHeldRole, machineColumnFor, occupancy, outsideCeiling, parkedOnMonitor, stageRoles, withColumn, type BoardConfig, type BoardState, type ColumnVerdict, type TaskStatus } from "./board-machine.js";

export interface EngineDeps {
  ctx: PluginContext;
  pluginId: string;
  companyId: string;
  config: GitHubConnectorConfig;
  client: GitHubClient;
  now: () => Date;
}

// "unchanged": a linked issue whose GitHub revision was already synced.
export type ApplyOutcome = "created" | "updated" | "linked_existing" | "skipped" | "unchanged";

interface RawEntry {
  raw: GitHubRawIssue;
  repository: string;
}

/** paperclip#384: "owner/repo#n", lower-cased, as dependency-priority keys issues. */
function dependencyKeyOf(entry: RawEntry): string {
  return refKey({ repository: entry.repository, number: entry.raw.number });
}

/** paperclip#384: native blocked_by relations created per poll, at most. */
const MAX_NATIVE_DEPENDENCY_WRITES = 10;

const CLOSED = new Set(["done", "cancelled"]);
const REOPENABLE = new Set(["done", "cancelled", "in_review"]);
// A status that reopens a task acts on a finished round only.
const FINISHED = new Set(["done", "in_review"]);
/**
 * agents-brain-community#668: GitHub author associations of a person of the
 * organization. Only their comment answers a blocked task's question; anyone
 * can comment on a public repository.
 */
const ORG_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const WAKEABLE = new Set(["todo", "in_progress"]);
const NOT_STARTED = new Set(["backlog", "todo"]);
const DEFAULT_ROUTES = new Set(["default_route", "triage_fallback"]);
/**
 * paperclip#348 (CON-1558): routes that no stage label drives. A finished
 * round on one of them in Working has nobody to hand it off (a reopened issue
 * routes by its "reopened" state rule, not the default route: ui-ppc#144).
 */
const FALLBACK_ROUTES = new Set(["default_route", "triage_fallback", "state", "project_column", "user_mapping", "repository"]);
// Routes a label picked (#131).
const LABEL_ROUTES = new Set(["label", "agent_label", "delivery_gates"]);
// agents-brain-community#695: routes whose agent takes an ownerless task on a Working card.
// agents-brain-community#732 (api-monitor#65 / CON-1897): in a repository owned
// by another agent the QA rejection (agent:developer) routes to the owner by the
// repository rule, so that route takes an ownerless task too.
const ORPHAN_ROUTES = new Set([...LABEL_ROUTES, "state", "repository"]);
// Statuses a label route activates to todo; a finished round is reopened.
const LABEL_ACTIVATES = new Set(["backlog", "blocked"]);
/** Statuses a gates-complete task can be stranded in with the wrong agent (paperclip#348). */
const GATES_STRAY_STATUSES = new Set(["todo", "in_progress", "in_review", "backlog"]);
// paperclip#285: statuses a deleted GitHub issue cancels (no work running or in review).
const CANCEL_ON_DELETE = new Set(["backlog", "todo", "blocked"]);
// agents-brain-community#571: the last of the six delivery tags. A closed
// issue that carries it is delivered, so its task is done.
const PRODUCTION_LABEL = "agent:devops:production";
// agents-brain-community#595 (temporary, until the owner orders back to Sundays):
// a card in a release column routed by a project_column rule is human
// authorization to publish now. It is exempt from admission, and dispatch,
// re-route and reopen treat it as work for the rule's agent.
const DEPLOY_COLUMNS = new Set(["deploy", "deploy hlg"]);
/** Labels and GitHub assignees: what a person changes on the issue (abc#630). */
function signalFingerprint(task: ExternalTask): string {
  return hash(JSON.stringify([[...task.labels].sort(), task.assignees.map((a) => normalizeName(a.externalUserId)).sort()]));
}

/** True for a dispatch fingerprint stored before abc#630 (five fields). */
function legacyDispatchFingerprint(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 5;
  } catch {
    return false;
  }
}

/** Creation time in ms; String(Date) does not sort chronologically. */
const createdMs = (issue: { createdAt: Date | string }) => new Date(issue.createdAt).getTime();
/** A todo parked on a future monitor waits; it is not live work (#203, paperclip#348). */
export const isParkedOnMonitor = (issue: Pick<Issue, "status" | "monitorNextCheckAt">, now = Date.now()) =>
  parkedOnMonitor(issue.status, issue.monitorNextCheckAt, now);
/** paperclip#348: an enforce-mode decision uses a board read at most this old (a poll is ~15 min). */
const BOARD_FRESH_MS = 45 * 60_000;
/** CON-1778: Blocked cards checked per pass for a release (one GraphQL read each). */
const BLOCKED_RELEASE_LIMIT = 10;
/** paperclip#362 (R19): the reason written on GitHub and in Paperclip when a stalled task goes to Blocked. */
export function stallReason(since: string, minutes: number): string {
  return `Impedimento automático (paperclip#362): nenhuma atividade real (run, comentário, troca de status ou label) desde ${since || "a última leitura"}, mais de ${minutes} min. O card foi para Blocked e a vaga foi liberada para a próxima issue de Ready. Para retomar, o agente ou uma pessoa tira a task de blocked.`;
}

/** paperclip#362: statuses and columns the activity clock follows (R19), and Paperclip comment reads per pass. */
const STALL_STATUSES = new Set(["in_progress", "in_review", "blocked"]);
const STALL_COLUMNS = new Set(["ready", "working"]);
const STALL_COMMENT_READS = 20;
/** paperclip#399: open cards in Done (no production) restored per pass. */
const STRANDED_DONE_LIMIT = 20;
/**
 * Machine transitions the sweep applies from the fresh board read (paperclip#348).
 * paperclip#414: parkedToReady is gone (zero Working -> Ready, R05/R17).
 */
const SWEPT_TRANSITIONS = new Set(["productionToDone", "inReviewWithoutGatesToReady", "rcToInReview"]);
/**
 * paperclip#348: task statuses whose column the machine decides. Blocked
 * (external wait, agents-brain-community#591) stays config-driven. in_review
 * (the configured gate-checked hand-off) is no opinion: paperclip#414 dropped
 * the R17 parked card Working -> Ready, a stage task waiting stays in Working.
 */
const MACHINE_STATUSES = new Set(["in_progress", "done"]);
/** paperclip#348: columns the machine drives; elsewhere "no transition" is no opinion. */
const MACHINE_COLUMNS = new Set(["ready", "working", "done"]);

/** Most divergences/violations listed in one board-machine shadow log line. */
const SHADOW_LOG_LIMIT = 10;
/** Columns whose live tasks never occupy the global maxWorking cap (#203). */
const NOT_WORKING_COLUMNS = new Set([...DEPLOY_COLUMNS, "backlog", "blocked", "in review", "done"]);
/** Human columns: a todo parked there is never dispatched nor counted as live work (#691). */
const HUMAN_HOLD_COLUMNS = new Set(["backlog", "blocked", "in review"]);
/** paperclip#348 class (a): operational columns where a blocked agent task is reactivated. */
const OPEN_QUEUE_COLUMNS = new Set(["ready", "working"]);
/** paperclip#348 class (a): one reactivation per link per day, so a task that blocks again cannot loop. */
export const BLOCKED_REACTIVATION_SPACING_MS = 24 * 60 * 60_000;
/**
 * paperclip#348 class (a): a block must have been seen on an open card for this
 * long before it is reactivated, so a task its agent blocked moments ago (card
 * not yet moved, #591) is not undone. The 9 tasks of class (a) were stuck for days.
 */
export const BLOCKED_MIN_AGE_MS = 2 * 60 * 60_000;
/** First time (plugin clock) a link was seen blocked on an open card. The engine is rebuilt per job, so this lives here. */
const blockedSightings = new Map<string, number>();
/** Longest reuse of the Working-column snapshot inside one pass. */
const WORKING_SNAPSHOT_MS = 60_000;
/** A queued Deploy wake that has not started yet counts as in flight for this long. */
const DEPLOY_WAKE_GRACE_MS = 5 * 60_000;
/** Statuses a release hold parks in backlog (agents-brain-community#538). */
const RELEASE_HOLD_PARKS = new Set(["todo", "in_progress", "blocked"]);

function reviewerIds(issue: Issue): string[] {
  return (issue.executionPolicy?.stages ?? [])
    .filter((stage) => stage.type === "review")
    .flatMap((stage) => stage.participants.map((p) => p.agentId ?? ""))
    .filter(Boolean);
}
const STATE_NAMESPACE = "github-issues";

function errorOf(error: unknown): { category: GitHubError["category"]; message: string } {
  if (error instanceof GitHubError) return { category: error.category, message: error.message };
  return { category: "provider_payload", message: error instanceof Error ? error.message : String(error) };
}

export function linkScope(config: Pick<GitHubConnectorConfig, "host" | "owner">): string {
  return `${config.host}:${normalizeName(config.owner)}`;
}

export class SyncEngine {
  readonly links: LinkStore;
  readonly instanceId: string;
  health!: ConnectorHealth;
  outbound!: OutboundEngine;
  private readonly healthStore: HealthStore;
  private serviceAccountLogin: string | null = null;
  private agents: RoutableAgent[] | null = null;
  private issueCache = new Map<string, Issue>();
  private readonly deferred = new Map<string, string[]>();
  /** Earliest stage with a candidate waiting this poll (admission.stages). */
  private stageWaiting = Number.POSITIVE_INFINITY;
  /** Working-column issue ids for this pass (#203); null = read again. */
  private workingSnapshot: Set<string> | null = null;
  /**
   * paperclip#348 cut-over: the last full board read (refreshed every poll,
   * column moves the plugin made applied on top), its machine config and the
   * cards admitted since that read. Enforce mode decides from these.
   */
  /** paperclip#348: column moves the plugin issued in the current pass (shadow "after" state). */
  private readonly passMoves = new Map<string, string>();
  private board: { state: BoardState; config: BoardConfig; roles: Map<string, string>; readAt: number; admitted: number; laneAdmitted?: boolean } | null = null;
  private workingSnapshotAt = 0;
  private projectCache = new Map<string, ProjectItemState>();
  private commentCache = new Map<string, ExternalComment[]>();
  /** Links reopened during the current inbound pass. */
  private reopenedLinks = new Set<string>();
  // Links inside an updateLinked pass, and those already woken in it (#131).
  private passLinks = new Set<string>();
  private wokenInPass = new Set<string>();
  /** #595: agents that had a Deploy card routed in this pass; one batch wake each, after the pass. */
  private deployPending = new Set<string>();

  private constructor(private readonly deps: EngineDeps) {
    this.instanceId = connectorInstanceId(deps.companyId, deps.config);
    this.links = new LinkStore(deps.ctx, deps.companyId, linkScope(deps.config));
    this.healthStore = new HealthStore(deps.ctx, deps.companyId, this.instanceId);
  }

  static async open(deps: EngineDeps): Promise<SyncEngine> {
    const engine = new SyncEngine(deps);
    engine.health = await engine.healthStore.read();
    engine.health.warnings = [];
    engine.outbound = new OutboundEngine({
      ctx: deps.ctx,
      companyId: deps.companyId,
      config: deps.config,
      client: deps.client,
      health: engine.health,
      instanceId: engine.instanceId,
      now: deps.now,
      projectItemId: (link) => engine.projectItemId(link),
      boardColumn: (link, issue, status) => engine.boardColumn(link, issue, status),
      boardMoved: (link, column) => engine.boardMoved(link, column),
    });
    engine.serviceAccountLogin = await engine.resolveServiceAccount();
    return engine;
  }

  /** The effective config (panel plus governance board) this engine runs with. */
  get config(): GitHubConnectorConfig {
    return this.deps.config;
  }

  private nowIso(): string {
    return this.deps.now().toISOString();
  }

  private get originKind(): `plugin:${string}` {
    return `plugin:${this.deps.pluginId}:github-issue`;
  }

  private originId(externalTaskId: string): string {
    return `github:${this.deps.config.host}:${externalTaskId}`;
  }

  private async resolveServiceAccount(): Promise<string | null> {
    if (this.deps.config.serviceAccountLogin) return this.deps.config.serviceAccountLogin;
    const key = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: STATE_NAMESPACE, stateKey: `service-account:${this.instanceId}:${this.deps.config.authMode}` };
    const cached = await this.deps.ctx.state.get(key);
    if (typeof cached === "string") return cached;
    try {
      const login = await this.deps.client.viewerLogin();
      if (login) await this.deps.ctx.state.set(key, login);
      else this.health.warnings.push("could not resolve the GitHub login of the token; echo detection relies on the sync marker");
      return login;
    } catch (error) {
      this.health.warnings.push(`could not resolve GitHub service account: ${errorOf(error).message}`);
      return null;
    }
  }

  private async agentList(): Promise<RoutableAgent[]> {
    if (!this.agents) {
      const agents = await this.deps.ctx.agents.list({ companyId: this.deps.companyId, limit: 500 });
      this.agents = agents.map((a) => ({ id: a.id, name: a.name, urlKey: a.urlKey, role: (a as { role?: string | null }).role ?? null, status: a.status }));
    }
    return this.agents;
  }

  private async issue(issueId: string, fresh = false): Promise<Issue | null> {
    // The cache is only valid for reads the sync itself drives. A status
    // projection must bypass it: the harness can check a task out
    // (todo -> in_progress) while the importing poll is still running, and
    // the cached todo copy made catchUpStatus conclude nothing changed, so
    // the hand-on to Working never fired (#280).
    if (!fresh) {
      const cached = this.issueCache.get(issueId);
      if (cached) return cached;
    }
    const issue = await this.deps.ctx.issues.get(issueId, this.deps.companyId);
    if (issue) this.issueCache.set(issueId, issue);
    return issue;
  }

  /** The issue links to its task in GitHub (#69); filled on import and kept current. */
  private async syncExternalUrl(issue: Issue, url: string | null | undefined): Promise<Issue> {
    if (!url || issue.externalUrl === url) return issue;
    return this.updateIssue(issue.id, { externalUrl: url });
  }

  private async updateIssue(issueId: string, patch: Parameters<PluginContext["issues"]["update"]>[1]): Promise<Issue> {
    let effective = patch;
    if (patch.reviewerAgentId !== undefined) {
      // #266: the host refuses to change the reviewer while a review runs
      // (executionState set). The reviewer then stays as the review has it;
      // the rest of the patch (assignee, status, URL) still applies and the
      // sync does not count an error for it.
      const current = await this.deps.ctx.issues.get(issueId, this.deps.companyId);
      if (current?.executionState) {
        const { reviewerAgentId, ...rest } = patch;
        const wanted = reviewerAgentId ?? null;
        const now = reviewerIds(current);
        const same = wanted ? now.length === 1 && now[0] === wanted : now.length === 0;
        if (!same) {
          this.deps.ctx.logger.info("github sync kept the reviewer: review in progress", {
            companyId: this.deps.companyId,
            issueId,
            identifier: current.identifier ?? null,
            wantedReviewerAgentId: wanted,
            currentReviewerAgentIds: now,
          });
        }
        if (Object.keys(rest).length === 0) {
          this.issueCache.set(issueId, current);
          return current;
        }
        effective = rest;
      }
    }
    const updated = await this.deps.ctx.issues.update(issueId, effective, this.deps.companyId);
    this.issueCache.set(issueId, updated);
    return updated;
  }

  private async comment(issueId: string, body: string): Promise<void> {
    await this.deps.ctx.issues.createComment(issueId, body, this.deps.companyId);
  }

  private async repositories(): Promise<string[]> {
    if (this.deps.config.repositories.length > 0) return this.deps.config.repositories;
    return this.deps.client.listRepositories(this.deps.config.owner);
  }

  inScope(repository: string): boolean {
    const [owner] = repository.split("/");
    if (normalizeName(owner ?? "") !== normalizeName(this.deps.config.owner)) return false;
    const list = this.deps.config.repositories;
    return list.length === 0 || list.some((r) => normalizeName(r) === normalizeName(repository));
  }

  private async loadProjectStates(entries: RawEntry[], wholeBoard = false): Promise<void> {
    const project = this.deps.config.project;
    if (!project) return;
    const ids = entries.map((e) => e.raw.node_id).filter((id): id is string => typeof id === "string" && !this.projectCache.has(id));
    if (ids.length === 0) return;
    // #280 / paperclip#435: the poll reads the whole board once per pass over
    // REST (core budget) and every later lookup of the pass reuses it, so a
    // GraphQL refusal no longer stops the poll before admission and hand-off.
    // A webhook asks only for its card (client.projectStates: 1 GraphQL point)
    // and never pages the board.
    const states = wholeBoard ? await this.deps.client.projectBoardStates(project) : await this.deps.client.projectStates(ids, project);
    for (const id of ids) {
      const state = states.get(id);
      if (state) this.projectCache.set(id, state);
    }
  }

  private projectMetaCache: ProjectMeta | null = null;

  /**
   * Project association (ControleOnline): an open issue outside the project
   * that carries a routing label (label rule or agent: label) is added to
   * the project in the first open status, so the same poll imports it.
   * Issues already in the project are never moved here — Backlog, Blocked
   * and every other column are untouched. Unlabelled issues are not added,
   * so the board is not flooded with every open issue of the org. Capped
   * per poll; the rest are picked up by later polls.
   */
  private async autoAddLabelledToProject(entries: RawEntry[]): Promise<number> {
    const project = this.deps.config.project;
    if (!project?.autoAddLabelled || !outboundAllowed(this.deps.config)) return 0;
    const targetStatus = this.deps.config.openStatuses.find((s) => s !== "open");
    if (!targetStatus) return 0;
    let added = 0;
    for (const entry of entries) {
      if (added >= 25) break;
      const nodeId = entry.raw.node_id;
      if (!nodeId || entry.raw.state !== "open" || this.projectCache.has(nodeId)) continue;
      if (!this.inScope(entry.repository)) continue;
      const task = this.normalize(entry);
      if (!this.deps.config.labels.every((label) => task.labels.includes(normalizeName(label)))) continue;
      if (!(await this.labelOpens(task))) continue;
      try {
        // Defence in depth (2026-12-24, ui-ppc#116 Working->Ready): a cache
        // miss is not proof the issue is outside the project. Re-check this
        // one issue directly; if it already has a project item, cache its
        // real column and never reset it to the auto-add column.
        const existing = await this.deps.client.projectStates([nodeId], project).catch(() => null);
        const found = existing?.get(nodeId);
        if (found) {
          this.projectCache.set(nodeId, found);
          continue;
        }
        this.projectMetaCache ??= await this.deps.client.projectMeta(project);
        const option = this.projectMetaCache.options.find((o) => normalizeName(o.name) === targetStatus);
        if (!option) {
          this.health.warnings.push(`project auto-add: status "${targetStatus}" does not exist in project ${project.owner}#${project.number}`);
          break;
        }
        const itemId = await this.deps.client.addProjectItem(this.projectMetaCache.projectId, nodeId);
        await this.deps.client.setProjectColumn(this.projectMetaCache, itemId, option.id);
        this.projectCache.set(nodeId, { itemId, column: option.name });
        added += 1;
        this.deps.ctx.logger.info("github issue added to project", { companyId: this.deps.companyId, repository: entry.repository, number: entry.raw.number, column: option.name });
      } catch (error) {
        this.health.warnings.push(`project auto-add failed for ${entry.repository}#${entry.raw.number}: ${errorOf(error).message}`);
      }
    }
    return added;
  }

  /**
   * agents-brain-community#696: code merged from an issue without a stage
   * label skipped every gate, and the Manager only caught it hours later
   * (detector 13). Each poll reads the pull requests merged since the last
   * check; an open issue of the owner they reference with no stage label
   * gets `project.mergedPrStageLabel` (agent:qa), so auto-add takes it to the
   * project and the same poll imports and routes it. Issues in a human column
   * (Backlog, Blocked, In Review) are never touched (R10), nor umbrellas
   * ([Pacote] title or with sub-issues, paperclip#430). Capped per poll.
   */
  private async labelMergedPrIssues(entries: RawEntry[]): Promise<number> {
    const project = this.deps.config.project;
    const label = project?.mergedPrStageLabel ?? "";
    if (!project?.autoAddLabelled || !label || !outboundAllowed(this.deps.config)) return 0;
    const key = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "github-issues", stateKey: `merged-pr-stage-label:v1:${this.deps.config.host}` };
    const nowMs = this.deps.now().getTime();
    const last = await this.deps.ctx.state.get(key) as { checkedAt?: string } | null;
    const lastMs = last?.checkedAt ? Date.parse(last.checkedAt) : Number.NaN;
    const sinceMs = Number.isNaN(lastMs) ? nowMs - 3 * 3_600_000 : lastMs - 10 * 60_000;
    const since = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, "Z");
    let pulls: GitHubRawIssue[];
    try {
      pulls = await this.deps.client.searchPullRequests(`org:${this.deps.config.owner} is:pr is:merged merged:>=${since}`);
    } catch (error) {
      this.health.warnings.push(`merged pull request scan failed: ${errorOf(error).message}`);
      return 0;
    }
    const humanColumns = new Set<string>([BOARD_COLUMNS.backlog, BOARD_COLUMNS.blocked, BOARD_COLUMNS.inReview]);
    const done = new Set<string>();
    let labelled = 0;
    for (const pull of pulls) {
      const pullRepo = repositoryOf(pull, "");
      if (!pullRepo) continue;
      const refs = mergedPrRefs(`${pull.title ?? ""}\n${pull.body ?? ""}`, pullRepo, this.deps.config.owner);
      for (const ref of refs) {
        if (labelled >= 25) break;
        const refKeyText = `${normalizeName(ref.repository)}#${ref.number}`;
        if (done.has(refKeyText) || !this.inScope(ref.repository)) continue;
        done.add(refKeyText);
        try {
          const raw = await this.deps.client.getIssue(ref.repository, ref.number);
          if (!raw || raw.pull_request || raw.state !== "open") continue;
          // paperclip#430: an umbrella ([Pacote] title or native sub-issues) has no
          // delivery of its own; agent:qa on it took a Working slot and QA rejected
          // it (api-monitor#65, CON-1897). The work is checked on the sub-issues.
          const subIssues = raw.sub_issues_summary?.total ?? 0;
          if (/^\s*\[pacote\]/i.test(raw.title ?? "") || subIssues > 0) {
            this.deps.ctx.logger.info("merged pull request skipped umbrella issue", { companyId: this.deps.companyId, repository: ref.repository, number: ref.number, pull: `${pullRepo}#${pull.number}`, reason: subIssues > 0 ? `has ${subIssues} sub-issues` : "[Pacote] title" });
            continue;
          }
          const names = (raw.labels ?? []).map((l) => normalizeName(typeof l === "string" ? l : l.name ?? ""));
          if (stageRoles(names).length > 0) continue;
          if (raw.node_id) {
            let state = this.projectCache.get(raw.node_id);
            if (!state) {
              state = (await this.deps.client.projectStates([raw.node_id], project).catch(() => null))?.get(raw.node_id);
              if (state) this.projectCache.set(raw.node_id, state);
            }
            if (state && humanColumns.has(normalizeName(state.column ?? ""))) continue;
          }
          await this.deps.client.addLabels(ref.repository, ref.number, [label]);
          await this.deps.client.addComment(ref.repository, ref.number, `Merged pull request ${pullRepo}#${pull.number} references this issue, which had no stage label. Added \`${label}\` so the delivery goes through the gates (agents-brain-community#696).`).catch(() => undefined);
          const labels = [...(raw.labels ?? []), { name: label }];
          const existing = entries.find((e) => e.raw.id === raw.id);
          if (existing) existing.raw = { ...existing.raw, labels };
          else entries.push({ raw: { ...raw, labels }, repository: repositoryOf(raw, ref.repository) });
          labelled += 1;
          this.deps.ctx.logger.info("merged pull request issue labelled", { companyId: this.deps.companyId, repository: ref.repository, number: ref.number, pull: `${pullRepo}#${pull.number}`, label });
        } catch (error) {
          this.health.warnings.push(`merged pull request label failed for ${ref.repository}#${ref.number}: ${errorOf(error).message}`);
        }
      }
    }
    await this.deps.ctx.state.set(key, { checkedAt: new Date(nowMs).toISOString() });
    return labelled;
  }

  /**
   * paperclip#416 (agents-brain-community#717): a pull request that changes the
   * database puts agent:dba on its issue, so the DBA reviews it before QA. Each
   * poll reads the pull requests updated since the last one in the configured
   * repositories (default: every api-* of the owner). Nothing happens in a
   * company without an available DBA agent. Backlog and Blocked are not touched (R10): the
   * pull request stays pending and is read again. In Review, Deploy and Done are
   * past this stage; the RC gate of the governance repository covers them.
   */
  private async labelDatabaseChanges(entries: RawEntry[]): Promise<number> {
    const project = this.deps.config.project;
    const review = this.deps.config.databaseReview ?? DATABASE_REVIEW_DEFAULTS;
    if (!review.enabled || !project?.autoAddLabelled || !outboundAllowed(this.deps.config)) return 0;
    const agents = await this.agentList();
    const dba = findAgentForLabelName(agents, "dba");
    if (!dba) return 0;
    if (isAgentUnavailable(agents, dba.id)) {
      // The label would route to nobody. The scan resumes from the last check.
      this.health.warnings.push(`database change scan skipped: agent ${dba.name} is in status ${dba.status}`);
      return 0;
    }
    const key = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "github-issues", stateKey: `database-review:v1:${this.deps.config.host}` };
    const nowMs = this.deps.now().getTime();
    const stored = (await this.deps.ctx.state.get(key) ?? {}) as { checkedAt?: string; pending?: string[]; records?: Record<string, DatabaseReviewRecord> };
    const lastMs = stored.checkedAt ? Date.parse(stored.checkedAt) : Number.NaN;
    const since = new Date(Number.isNaN(lastMs) ? nowMs - 3 * 3_600_000 : lastMs - 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const records = new Map(Object.entries(stored.records ?? {}));
    const pending = new Set<string>();
    const queue = new Map<string, { repository: string; number: number }>();
    const enqueue = (ref: string) => {
      const match = /^(.+)#(\d+)$/.exec(ref);
      if (match) queue.set(ref, { repository: match[1]!, number: Number(match[2]) });
    };
    for (const ref of stored.pending ?? []) enqueue(ref);
    // An acceptance changes the issue, not the pull request: read it again once
    // to remember what was accepted, so a later change is recognised.
    const accepted = new Set(entries
      .filter((e) => (e.raw.labels ?? []).some((l) => normalizeName(typeof l === "string" ? l : l.name ?? "") === DATABASE_ACCEPTED_LABEL))
      .map((e) => `${normalizeName(e.repository)}#${e.raw.number}`));
    for (const [recordKey, record] of records) {
      const [pullRef, issueRef] = recordKey.split(">");
      if (!record.accepted && pullRef && issueRef && accepted.has(issueRef)) enqueue(pullRef);
    }
    try {
      for (const pull of await this.deps.client.searchPullRequests(`org:${this.deps.config.owner} is:pr updated:>=${since}`)) {
        const repository = repositoryOf(pull, "");
        if (repository) queue.set(`${normalizeName(repository)}#${pull.number}`, { repository, number: pull.number });
      }
    } catch (error) {
      this.health.warnings.push(`database change scan failed: ${errorOf(error).message}`);
      return 0;
    }
    let labelled = 0;
    for (const [pullKey, { repository, number }] of queue) {
      if (!this.inScope(repository) || !review.repositories.some((glob) => repositoryMatches(glob, repository))) continue;
      // At most 25 labels per poll; the rest keeps its place for the next one.
      if (labelled >= 25) {
        pending.add(pullKey);
        continue;
      }
      try {
        const pull = await this.deps.client.pullRequest(repository, number);
        if (!pull || (pull.state === "closed" && !pull.merged_at) || isReleaseBranch(pull.head?.ref ?? "")) continue;
        const files = databaseFiles(await this.deps.client.pullRequestFiles(repository, number));
        if (files.length === 0) {
          records.delete(pullKey);
          continue;
        }
        const fingerprint = databaseFingerprint(files);
        const refs = pullRequestIssues(`${pull.title ?? ""}\n${pull.body ?? ""}`, pull.head?.ref ?? "", repository, this.deps.config.owner);
        if (refs.length === 0) this.health.warnings.push(`database change without an issue: ${repository}#${number}`);
        for (const ref of refs) {
          if (!this.inScope(ref.repository)) continue;
          const raw = await this.deps.client.getIssue(ref.repository, ref.number);
          if (!raw || raw.state !== "open") continue;
          const names = (raw.labels ?? []).map((l) => normalizeName(typeof l === "string" ? l : l.name ?? ""));
          const recordKey = `${pullKey}>${normalizeName(ref.repository)}#${ref.number}`;
          const step = databaseReviewStep(names, fingerprint, records.get(recordKey));
          if (step.action !== "none") {
            const column = await this.columnOf(raw, project);
            if (column === BOARD_COLUMNS.backlog || column === BOARD_COLUMNS.blocked) {
              pending.add(pullKey);
              continue;
            }
            if (column === BOARD_COLUMNS.inReview || column === BOARD_COLUMNS.deploy || column === BOARD_COLUMNS.deployHlg || column === BOARD_COLUMNS.done) continue;
            await this.requestDatabaseReview(entries, raw, ref, names, `${repository}#${number}`, files.map((f) => f.filename), step.action === "again");
            labelled += 1;
          }
          // Last in, last out: the newest records survive the cap below.
          records.delete(recordKey);
          records.set(recordKey, step.record);
        }
      } catch (error) {
        pending.add(pullKey);
        this.health.warnings.push(`database change check failed for ${repository}#${number}: ${errorOf(error).message}`);
      }
    }
    await this.deps.ctx.state.set(key, {
      checkedAt: new Date(nowMs).toISOString(),
      pending: [...pending].slice(-100),
      records: Object.fromEntries([...records].slice(-500)),
    });
    return labelled;
  }

  /** Normalized project column of an issue (cached, else read); null = not on the board. */
  private async columnOf(raw: GitHubRawIssue, project: ProjectConfig): Promise<string | null> {
    if (!raw.node_id) return null;
    let state = this.projectCache.get(raw.node_id);
    if (!state) {
      state = (await this.deps.client.projectStates([raw.node_id], project)).get(raw.node_id);
      if (state) this.projectCache.set(raw.node_id, state);
    }
    return state?.column ? normalizeName(state.column) : null;
  }

  /** Puts agent:dba on the issue, takes the later stages out and explains it once. */
  private async requestDatabaseReview(entries: RawEntry[], raw: GitHubRawIssue, ref: { repository: string; number: number }, names: string[], pull: string, files: string[], again: boolean): Promise<void> {
    const { client } = this.deps;
    // The stage goes in before the others leave: the issue never has no stage.
    await client.addLabels(ref.repository, ref.number, [DATABASE_STAGE_LABEL]);
    const removed = [...stagesAfterDatabase(names), ...(again ? [DATABASE_ACCEPTED_LABEL] : [])];
    for (const label of removed) await client.removeLabel(ref.repository, ref.number, label);
    const shown = files.slice(0, 10).map((f) => `\`${f}\``).join(", ") + (files.length > 10 ? ` and ${files.length - 10} more` : "");
    const reason = again ? "changed the database after the DBA review" : "changes the database";
    await client.addComment(ref.repository, ref.number, `Pull request ${pull} ${reason} (${shown}). Added \`${DATABASE_STAGE_LABEL}\`: the DBA reviews it after the Developer and before QA.`).catch(() => undefined);
    const labels = [...(raw.labels ?? []).filter((l) => !removed.includes(normalizeName(typeof l === "string" ? l : l.name ?? ""))), { name: DATABASE_STAGE_LABEL }];
    const existing = entries.find((e) => e.raw.id === raw.id);
    if (existing) existing.raw = { ...existing.raw, labels };
    else entries.push({ raw: { ...raw, labels }, repository: repositoryOf(raw, ref.repository) });
    this.deps.ctx.logger.info("database change sent to the DBA", { companyId: this.deps.companyId, repository: ref.repository, number: ref.number, pull, again });
  }

  private async projectItemId(link: TaskLink): Promise<string | null> {
    const raw = await this.deps.client.getIssue(link.repository, link.number);
    if (!raw?.node_id) return null;
    this.projectCache.delete(raw.node_id);
    await this.loadProjectStates([{ raw, repository: repositoryOf(raw, link.repository) }]);
    return this.projectCache.get(raw.node_id)?.itemId ?? null;
  }

  normalize(entry: RawEntry): ExternalTask {
    const project = entry.raw.node_id ? this.projectCache.get(entry.raw.node_id) ?? null : null;
    return normalizeIssue(entry.raw, entry.repository, this.deps.config, this.serviceAccountLogin, project);
  }

  /** The person that owns the task, if any (#190): see human-ownership.ts. */
  humanOwner(task: ExternalTask): string | null {
    return humanOwner(this.deps.config, task);
  }

  private get ownership(): OwnershipPort {
    return {
      config: this.deps.config,
      now: () => this.nowIso(),
      keyOf: (link, task) => this.keyOf(link, task),
      updateIssue: (issueId, patch) => this.updateIssue(issueId, patch),
      comment: (issueId, body) => this.comment(issueId, body),
      wake: (link, issue, reason) => this.wake(link, issue, reason),
      saveLink: (link) => this.links.save(link),
    };
  }

  isCandidate(task: ExternalTask): boolean {
    if (this.humanOwner(task)) return false;
    if (task.envelope.issueState !== "open") return false;
    if (!this.deps.config.labels.every((label) => task.labels.includes(normalizeName(label)))) return false;
    const columns = this.deps.config.project?.columns ?? [];
    if (columns.length > 0) {
      const column = normalizeName(task.envelope.projectColumn ?? "");
      if (!columns.some((c) => normalizeName(c) === column)) return false;
    }
    return true;
  }

  private async fetchComments(task: ExternalTask): Promise<ExternalComment[]> {
    const cached = this.commentCache.get(task.externalId);
    if (cached) return cached;
    const raw = await this.deps.client.listComments(task.envelope.repository, task.envelope.number);
    const comments = raw.map((c) => normalizeComment(c, this.serviceAccountLogin));
    this.commentCache.set(task.externalId, comments);
    return comments;
  }

  private isEcho(comment: ExternalComment): boolean {
    return comment.actor.isConnectorServiceAccount || comment.actor.isBot === true || hasSyncMarker(comment.body);
  }

  private recentHumanComments(comments: ExternalComment[]): ExternalComment[] {
    const max = this.deps.config.maxImportedComments;
    if (max === 0) return [];
    return comments.filter((c) => !this.isEcho(c) && !parseCommand(c.body)).slice(-max);
  }

  private get pointer(): boolean {
    return this.deps.config.importBody === "pointer";
  }

  /** The issue body: a pointer to the GitHub issue, or the legacy full packet. */
  private async renderBody(task: ExternalTask, routedBy: RoutingDecision["ruleKind"], comments?: ExternalComment[]): Promise<string> {
    const packageSection = await this.packageSection(task);
    if (this.pointer) return renderPointer(task) + packageSection;
    const recent = this.recentHumanComments(comments ?? (await this.fetchComments(task)));
    return renderPacket({ task, comments: recent, syncMode: this.deps.config.syncMode, runMode: this.deps.config.runMode, routedBy }) + packageSection;
  }

  /** #311 item 2: the children the parent's task carries, when executeAsOne is on. */
  private async packageSection(task: ExternalTask): Promise<string> {
    if (!this.deps.config.packages?.executeAsOne) return "";
    const { repository, number } = task.envelope;
    if (!repository || typeof number !== "number") return "";
    let children: GitHubRawIssue[] = [];
    try {
      children = await this.deps.client.listSubIssues(repository, number);
    } catch (error) {
      this.health.warnings.push(`sub-issues of ${repository}#${number}: ${error instanceof Error ? error.message : String(error)}`);
      return "";
    }
    const open = children.filter((c) => (c.state ?? "open") === "open");
    if (open.length === 0) return "";
    const lines = open.map((c) => `- ${repositoryOf(c, repository)}#${c.number} ${c.title ?? ""}`.trimEnd());
    return ["", "", "## Pacote", "", "Esta task leva o pacote inteiro (paperclip#311): execute todas as filhas abaixo na mesma passada, cada uma no seu repositório.", "", ...lines].join("\n");
  }

  /** What the issue body depends on. A pointer body changes with the title only. */
  private externalHash(task: ExternalTask): string {
    if (this.pointer) return hash(JSON.stringify(["pointer", task.title]));
    return hash(JSON.stringify([task.title, task.description]));
  }

  /**
   * #69: every issue this connector ever imported links to its task in GitHub,
   * finished ones included. Runs once per company (a state flag), on the first
   * sync after the field shipped, inside the sync's engine: one secret
   * resolution and no GitHub API calls. The link store gives the URL; an issue
   * with no link left falls back to what the import recorded (origin or title).
   * Only missing or stale links are written, so a rerun changes nothing.
   */
  async backfillExternalUrls(): Promise<number> {
    const flag = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "github-issues", stateKey: `external-url-backfill:v1:${this.deps.config.host}` };
    if (await this.deps.ctx.state.get(flag)) return 0;
    const byIssue = new Map<string, string>();
    for (let offset = 0, page = 0; page < 100; page += 1, offset += 1000) {
      const links = await this.links.list(1000, offset);
      if (links.length === 0) break;
      for (const link of links) if (link.issueId && link.externalUrl) byIssue.set(link.issueId, link.externalUrl);
    }
    let updated = 0;
    const seen = new Set<string>();
    const apply = async (issue: Issue) => {
      seen.add(issue.id);
      const linked = byIssue.get(issue.id) ?? null;
      const url = linked ?? (issue.externalUrl ? null : this.externalUrlFromOrigin(issue));
      if (!url || issue.externalUrl === url) return;
      await this.updateIssue(issue.id, { externalUrl: url });
      updated += 1;
    };
    const PAGE = 500;
    for (let offset = 0; ; offset += PAGE) {
      const issues = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, limit: PAGE, offset });
      for (const issue of issues) await apply(issue);
      if (issues.length < PAGE) break;
    }
    // Linked to an issue the connector did not create (matched on import).
    for (const issueId of byIssue.keys()) {
      if (seen.has(issueId)) continue;
      const issue = await this.deps.ctx.issues.get(issueId, this.deps.companyId);
      if (issue) await apply(issue);
    }
    await this.deps.ctx.state.set(flag, this.nowIso());
    return updated;
  }

  private externalUrlFromOrigin(issue: Issue): string | null {
    // The import titles the issue "[owner/repo#123] title".
    const match = /^\[([^/\s\]]+)\/([^#\s\]]+)#(\d+)\]/.exec(issue.title ?? "");
    return match ? `${this.deps.config.webBaseUrl.replace(/\/+$/, "")}/${match[1]}/${match[2]}/issues/${match[3]}` : null;
  }

  async poll(full: boolean): Promise<{ created: number; updated: number; reconciled: number; errors: number }> {
    try {
      const backfilled = await this.backfillExternalUrls();
      if (backfilled > 0) this.deps.ctx.logger.info("external links backfilled", { companyId: this.deps.companyId, issues: backfilled });
    } catch (error) {
      this.health.warnings.push(`external link backfill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const stats = { created: 0, updated: 0, reconciled: 0, errors: 0 };
    const startedAt = this.deps.now();
    if (!inboundAllowed(this.deps.config)) {
      this.health.warnings.push(`syncMode ${this.deps.config.syncMode} skips inbound polling`);
      return stats;
    }
    const cursor = this.health.pollCursor ? new Date(this.health.pollCursor) : null;
    // A column move does not change the issue's updated_at, so with a project
    // every poll lists the open issues to see moves into an open status.
    const columnFilter = this.deps.config.project !== null;
    const incremental = !full && !columnFilter && cursor !== null && !Number.isNaN(cursor.getTime());
    const since = incremental && cursor ? new Date(cursor.getTime() - this.deps.config.pollOverlapMinutes * 60_000).toISOString() : null;
    let entries: RawEntry[] = [];
    try {
      for (const repository of await this.repositories()) {
        const raws = await this.deps.client.listIssues(repository, { since, labels: this.deps.config.labels, state: incremental ? "all" : "open" });
        entries.push(...raws.map((raw) => ({ raw, repository: repositoryOf(raw, repository) })));
      }
      await this.loadProjectStates(entries, true);
      await this.labelMergedPrIssues(entries);
      await this.labelDatabaseChanges(entries);
      await this.autoAddLabelledToProject(entries);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), at: this.nowIso() });
      stats.errors += 1;
      return stats;
    }
    entries = entries.filter((e) => this.inScope(e.repository));
    // paperclip#348 shadow mode: the read state before this pass acts.
    this.passMoves.clear();
    const shadowBefore = await this.boardShadowState(entries, false);
    await this.rememberBoard(shadowBefore);
    // #311: loose issues with evident siblings enter as one package.
    const packageHeld = await this.groupPackages(entries);
    // Highest priority first, so a free slot goes to it: the agent's place in
    // admission.stages, then admission.priority.
    const { priority, stages } = this.deps.config.admission;
    if (priority.length > 0 || stages.length > 0) {
      const agents = stages.length > 0 ? await this.agentList() : [];
      const tasks = entries.map((entry) => this.normalize(entry));
      // paperclip#384: a dependency inherits the rank of what it unblocks.
      const inherited = await this.dependencyRanks(entries, tasks).catch((error: unknown) => {
        this.health.warnings.push(`dependency priority skipped: ${error instanceof Error ? error.message : String(error)}`);
        return new Map<string, number>();
      });
      const ranked = entries.map((entry, i) => {
        const task = tasks[i]!;
        const rank = inherited.get(dependencyKeyOf(entry)) ?? this.priorityRank(task);
        return { entry, stage: stages.length > 0 ? this.stageRank(resolveRoute(task, this.deps.config, agents).agentId, agents) : 0, rank };
      });
      ranked.sort((a, b) => a.stage - b.stage || a.rank - b.rank);
      entries = ranked.map((r) => r.entry);
    }
    this.deferred.clear();
    this.stageWaiting = Number.POSITIVE_INFINITY;
    this.workingSnapshot = null;
    const seen = new Set<string>();
    const passed = new Set<string>();
    for (const entry of entries) {
      seen.add(String(entry.raw.id));
      if (packageHeld.has(entryKey(entry))) {
        this.defer("package_pending", `${entry.repository}#${entry.raw.number}`);
        continue;
      }
      try {
        // A manual (full) sync revisits every linked issue; a scheduled one
        // only those GitHub changed since the last pass.
        const outcome = await this.applyEntry(entry, true, full);
        // An unchanged issue stays eligible for the reconcile window, which
        // repairs drift on the Paperclip side. It still goes through
        // catchUpStatus: a checkout changes nothing on GitHub (#280).
        if (outcome !== "unchanged") passed.add(String(entry.raw.id));
        if (outcome === "created" || outcome === "linked_existing") stats.created += 1;
        if (outcome === "updated") stats.updated += 1;
      } catch (error) {
        stats.errors += 1;
        recordError(this.health, { ...errorOf(error), message: `${entry.repository}#${entry.raw.number}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
    if (this.deferred.size > 0) {
      const parts = [...this.deferred].map(([reason, keys]) => `${reason} ${keys.length} (${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""})`);
      this.health.warnings.push(`admission deferred: ${parts.join("; ")}`);
      this.deps.ctx.logger.info("admission deferred", { companyId: this.deps.companyId, deferred: Object.fromEntries([...this.deferred].map(([r, k]) => [r, k])) });
    }
    // agents-brain-community#654: a project poll lists open issues only.
    if (columnFilter) for (const id of await this.refreshUnlisted(seen)) passed.add(id);
    await this.catchUpStatus(seen);
    await this.flushDeployBatches();
    await this.dispatchQueued();
    this.health.pollCursor = startedAt.toISOString();
    this.health.lastPollAt = this.nowIso();
    stats.reconciled = await this.reconcile(passed);
    await this.closeDeliveredParents(entries);
    await this.markManagerClosure(startedAt);
    await this.wakeCompletedParents(entries);
    await this.promoteBacklog();
    await this.runBoardShadow(entries, shadowBefore);
    await this.sweepParked();
    await this.sweepReleasedBlocked();
    await this.sweepStrandedDone();
    await this.sweepStalled();
    if (stats.errors === 0) {
      // A clean sync clears the error the last failure left behind, as the Jira connector does.
      this.health.lastError = null;
      if (this.health.status !== "paused") this.health.status = "healthy";
    }
    return stats;
  }

  /**
   * paperclip#348 shadow mode: the board as the pure decision machine sees it.
   * Read-only (links, Paperclip tasks by origin, the project cache this pass
   * already loaded); it bypasses the engine's caches so it cannot change what
   * the pass decides. Returns null on any failure: the shadow never breaks a sync.
   */
  private async boardShadowState(entries: RawEntry[], after: boolean): Promise<BoardState | null> {
    if (!this.deps.config.project) return null;
    try {
      const links = new Map<string, TaskLink>();
      for (let offset = 0, page = 0; page < 100; page += 1, offset += 1000) {
        const batch = await this.links.list(1000, offset);
        if (batch.length === 0) break;
        for (const link of batch) if (link.status !== "unlinked" && link.issueId) links.set(link.externalTaskId, link);
      }
      const issues = new Map<string, Issue>();
      const PAGE = 500;
      for (let offset = 0; offset < 100 * PAGE; offset += PAGE) {
        const batch = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, limit: PAGE, offset });
        for (const issue of batch) issues.set(issue.id, issue);
        if (batch.length < PAGE) break;
      }
      // Links matched to an issue the connector did not create (manual_link).
      let extra = 0;
      for (const link of links.values()) {
        if (issues.has(link.issueId) || extra >= 200) continue;
        extra += 1;
        const issue = await this.deps.ctx.issues.get(link.issueId, this.deps.companyId);
        if (issue) issues.set(issue.id, issue);
      }
      const agents = await this.shadowAgents();
      const tasks = entries.map((entry) => this.normalize(entry));
      return boardStateFromRead({
        now: this.nowIso(),
        config: this.deps.config,
        tasks,
        links,
        issues,
        roles: agentRoles(agents),
        pendingMoves: after ? this.passMoves : undefined,
        // paperclip#362: the sweep decides from the after-pass read only.
        activity: after ? await this.activityClocks(tasks, links, issues) : undefined,
      });
    } catch (error) {
      this.deps.ctx.logger.warn("[plugin] board-machine shadow read failed", { companyId: this.deps.companyId, error: errorOf(error).message });
      return null;
    }
  }

  /**
   * paperclip#362 (R19): advances the activity clock of every live task on a
   * Ready/Working card and returns issue id -> last real activity. The clock
   * moves with what agents and people change, never with the plugin's own
   * writes (see activityFingerprint). A candidate past stallMinutes has its
   * Paperclip comments read (a run leaves one), STALL_COMMENT_READS per pass;
   * one not read is not judged this pass. Any failure = no clock (nothing stalls).
   */
  private async activityClocks(tasks: ExternalTask[], links: Map<string, TaskLink>, issues: Map<string, Issue>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const minutes = this.deps.config.stallMinutes ?? DEFAULT_STALL_MINUTES;
    if (!(minutes > 0)) return out;
    try {
      const key = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: STATE_NAMESPACE, stateKey: `stall-clock:v1:${this.instanceId}` };
      const stored = await this.deps.ctx.state.get(key);
      const prev = stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, ActivityClock>) : {};
      const next: Record<string, ActivityClock> = {};
      // Host wall clock, like the fresh board's `now` and the host's own times.
      const now = new Date().toISOString();
      const nowMs = Date.parse(now);
      let changed = false;
      let reads = 0;
      for (const task of tasks) {
        const link = links.get(task.externalId);
        const issue = link ? issues.get(link.issueId) : undefined;
        if (!link || !issue || next[issue.id] || !STALL_STATUSES.has(issue.status)) continue;
        if (!STALL_COLUMNS.has(normalizeName(task.envelope.projectColumn ?? ""))) continue;
        let clock = advanceActivityClock(prev[issue.id], issue, activityFingerprint(issue, task, link), now);
        let judged = true;
        if (nowMs - Date.parse(clock.at) > minutes * 60_000 && !this.hasActiveRun(issue)) {
          if (reads < STALL_COMMENT_READS) {
            reads += 1;
            const comment = lastRealCommentAt(await this.deps.ctx.issues.listComments(issue.id, this.deps.companyId));
            if (comment && comment > clock.at) clock = { ...clock, at: comment };
          } else {
            judged = false;
          }
        }
        next[issue.id] = clock;
        if (prev[issue.id] !== clock) changed = true;
        if (judged) out.set(issue.id, clock.at);
      }
      if (changed || Object.keys(prev).length !== Object.keys(next).length) await this.deps.ctx.state.set(key, next);
    } catch (error) {
      this.deps.ctx.logger.warn("[plugin] stall activity clock failed", { companyId: this.deps.companyId, error: errorOf(error).message });
      return new Map();
    }
    return out;
  }

  /** Agents read for the shadow only: the engine's agent cache is left as the pass fills it. */
  private async shadowAgents(): Promise<RoutableAgent[]> {
    const agents = await this.deps.ctx.agents.list({ companyId: this.deps.companyId, limit: 500 });
    return agents.map((a) => ({ id: a.id, name: a.name, urlKey: a.urlKey, role: (a as { role?: string | null }).role ?? null, status: a.status }));
  }

  /**
   * paperclip#348 shadow mode: decideBoard() on the state read before the
   * pass, compared with the state after it, and the invariants of what the
   * plugin did, named by rule. Logged only; nothing is applied.
   */
  private async runBoardShadow(entries: RawEntry[], before: BoardState | null): Promise<void> {
    if (!before) return;
    try {
      const after = await this.boardShadowState(entries, true);
      if (!after) return;
      const agents = await this.shadowAgents();
      const report = shadowReport(before, after, boardConfigFromConnector(this.deps.config, agents), SHADOW_LOG_LIMIT);
      this.deps.ctx.logger.info("[plugin] board-machine shadow", { companyId: this.deps.companyId, mode: this.machineMode, ...report });
      await this.rememberBoard(after);
    } catch (error) {
      this.deps.ctx.logger.warn("[plugin] board-machine shadow failed", { companyId: this.deps.companyId, error: errorOf(error).message });
    }
  }

  /** paperclip#348: "enforce" unless the config switches the machine back to shadow. */
  private get machineMode(): "enforce" | "shadow" {
    return this.deps.config.boardMachine?.mode === "shadow" ? "shadow" : "enforce";
  }

  /** Keeps a fresh board read for enforce mode; a failed read leaves none (legacy rules apply). */
  private async rememberBoard(state: BoardState | null): Promise<void> {
    if (!state) {
      this.board = null;
      return;
    }
    try {
      const agents = await this.shadowAgents();
      const roles = agentRoles(agents);
      this.board = { state, config: boardConfigFromConnector(this.deps.config, agents, roles), roles, readAt: this.deps.now().getTime(), admitted: 0 };
    } catch {
      this.board = null;
    }
  }

  /** The board read enforce mode may decide from: fresh (within BOARD_FRESH_MS) or none. */
  private freshBoard(): NonNullable<SyncEngine["board"]> | null {
    if (this.machineMode !== "enforce" || !this.board) return null;
    if (this.deps.now().getTime() - this.board.readAt > BOARD_FRESH_MS) return null;
    // Monitor times are host wall-clock: "parked on a future monitor" is judged
    // against Date.now(), exactly like isParkedOnMonitor in the legacy count.
    return { ...this.board, state: { ...this.board.state, now: new Date().toISOString() } };
  }

  /**
   * paperclip#348 cut-over: the column the machine decides for a hand-on /
   * hand-off, for the statuses in MACHINE_STATUSES. Any failure = no opinion.
   */
  boardColumn(link: TaskLink, issue: Issue, status: string): ColumnVerdict | null {
    if (!MACHINE_STATUSES.has(status)) return null;
    const board = this.freshBoard();
    if (!board) return null;
    try {
      // The event itself is the run boundary: in_progress is the real start
      // (checkout), done is the end of the round even if the run id lingers.
      const task = { ...boardTask(issue, board.roles), status: status as TaskStatus, activeRun: status === "in_progress" };
      const verdict = machineColumnFor(board.state, `${link.repository}#${link.number}`, { column: link.baseSnapshot.stateName ?? null, task }, board.config);
      // A column the machine does not drive (Deploy HLG, Deploy, ...) with no
      // transition is no opinion: the configured move stays (#280 hand-on).
      if (verdict && verdict.transition === "none" && !MACHINE_COLUMNS.has(verdict.column ?? "")) return null;
      return verdict;
    } catch (error) {
      this.deps.ctx.logger.warn("[plugin] board-machine decision failed", { companyId: this.deps.companyId, externalKey: link.externalKey, error: errorOf(error).message });
      return null;
    }
  }

  /**
   * paperclip#348 sweep: each pass applies the machine's productionToDone
   * (R12, agents-brain-community#673), inReviewWithoutGatesToReady (R18) and
   * rcToInReview moves from the fresh board read; nothing else is moved here.
   * paperclip#414: no parkedToReady any more (zero Working -> Ready).
   */
  private async sweepParked(): Promise<void> {
    const board = this.freshBoard();
    if (!board || !outboundAllowed(this.deps.config) || !this.deps.config.writeBack.projectStatus) return;
    let wanted: Map<string, string>;
    const refs = new Map<string, { repository: string; number: number }>();
    try {
      wanted = new Map();
      for (const t of decideBoard(board.state, board.config).transitions) {
        // agents-brain-community#673: productionToDone (R12) was only logged in
        // enforce mode (api-platform-integration#586 sat in Ready with
        // agent:devops:production): the sweep applies it.
        // paperclip#348 (CON-1558): inReviewWithoutGatesToReady (R18, an ungated
        // card idle in In Review) and rcToInReview (paperclip#421, a homologated
        // card nobody holds) were decided but never applied.
        if (!SWEPT_TRANSITIONS.has(t.name)) continue;
        const move = t.actions.find((a) => a.kind === "moveColumn" || a.kind === "handOff");
        if (move?.kind === "moveColumn" && move.to) wanted.set(t.key, move.to);
        else if (move?.kind === "handOff" && move.to) wanted.set(t.key, move.to);
        refs.set(t.key, { repository: t.repository, number: t.number });
      }
    } catch (error) {
      this.deps.ctx.logger.warn("[plugin] board-machine parked sweep failed", { companyId: this.deps.companyId, error: errorOf(error).message });
      return;
    }
    for (let offset = 0, page = 0; wanted.size > 0 && page < 100; page += 1, offset += 1000) {
      const batch = await this.links.list(1000, offset);
      if (batch.length === 0) break;
      for (const link of batch) {
        const key = normalizeName(`${link.repository}#${link.number}`);
        const column = wanted.get(key);
        if (!column || link.status === "unlinked") continue;
        wanted.delete(key);
        await this.safeOutbound(async () => {
          const from = link.baseSnapshot.stateName ?? null;
          const moved = await this.outbound.machineMove(link, column);
          if (!moved) return;
          await this.links.save(link);
          const toDone = normalizeName(moved) === "done";
          this.deps.ctx.logger.info(toDone ? "[plugin] board-machine production to done" : "[plugin] board-machine swept move", { companyId: this.deps.companyId, externalKey: link.externalKey, from, column: moved, ruleId: toDone ? "R12-deploy-only-devops-production-to-done" : null });
        });
      }
    }
    // A card with no link (never imported: a person's delivery reviewed by the
    // gates, R18) moves on the project directly.
    for (const [key, column] of wanted) {
      const ref = refs.get(key);
      if (!ref) continue;
      await this.safeOutbound(async () => {
        const moved = await this.moveUnlinkedCard(ref, column);
        if (moved) this.deps.ctx.logger.info("[plugin] board-machine moved unlinked card", { companyId: this.deps.companyId, externalKey: key, column: moved });
      });
    }
  }

  /**
   * paperclip#362 (R19, owner's order over R10): a live task (in_progress,
   * in_review, blocked) with no live run and no real activity for longer than
   * stallMinutes goes to Blocked on GitHub and in Paperclip, with the reason on
   * both sides, and its slot frees for the next Ready issue. Applied from the
   * fresh board read like the other sweeps. The Paperclip task goes to blocked
   * too, so sweepReleasedBlocked gives the card back only when the agent or a
   * person takes the task out of blocked.
   */
  private async sweepStalled(): Promise<void> {
    const board = this.freshBoard();
    if (!board || !outboundAllowed(this.deps.config) || !this.deps.config.writeBack.projectStatus) return;
    const wanted = new Map<string, string>();
    try {
      const since = new Map(board.state.items.map((i) => [normalizeName(`${i.repository}#${i.number}`), i.task?.lastActivityAt ?? ""] as const));
      for (const t of decideBoard(board.state, board.config).transitions) {
        if (t.name === "stalledToBlocked") wanted.set(t.key, since.get(t.key) ?? "");
      }
    } catch (error) {
      this.deps.ctx.logger.warn("[plugin] board-machine stall sweep failed", { companyId: this.deps.companyId, error: errorOf(error).message });
      return;
    }
    const minutes = board.config.stallMinutes;
    for (let offset = 0, page = 0; wanted.size > 0 && page < 100; page += 1, offset += 1000) {
      const batch = await this.links.list(1000, offset);
      if (batch.length === 0) break;
      for (const link of batch) {
        const key = normalizeName(`${link.repository}#${link.number}`);
        if (!wanted.has(key) || link.status === "unlinked") continue;
        const since = wanted.get(key)!;
        wanted.delete(key);
        await this.safeOutbound(async () => {
          const from = link.baseSnapshot.stateName ?? null;
          const moved = await this.outbound.machineMove(link, BOARD_COLUMNS.blocked);
          if (!moved) return;
          await this.links.save(link);
          const reason = stallReason(since, minutes);
          const issue = await this.issue(link.issueId, true);
          if (issue) {
            if (issue.status !== "blocked") await this.updateIssue(issue.id, { status: "blocked" });
            await this.comment(issue.id, reason);
            await this.outbound.postComment(link, `stall:${since}`, reason, issue);
            await this.links.save(link);
          }
          this.deps.ctx.logger.info("[plugin] board-machine stalled to blocked", { companyId: this.deps.companyId, externalKey: link.externalKey, from, column: moved, since, ruleId: "R19-stalled-task-to-blocked" });
        });
      }
    }
  }

  /** Moves the project card of an issue with no task link; returns the column set, or null. */
  private async moveUnlinkedCard(ref: { repository: string; number: number }, target: string): Promise<string | null> {
    const project = this.deps.config.project;
    if (!project) return null;
    const raw = await this.deps.client.getIssue(ref.repository, ref.number);
    if (!raw?.node_id || raw.state !== "open") return null;
    this.projectMetaCache ??= await this.deps.client.projectMeta(project);
    const option = this.projectMetaCache.options.find((o) => normalizeName(o.name) === normalizeName(target));
    this.projectCache.delete(raw.node_id);
    await this.loadProjectStates([{ raw, repository: repositoryOf(raw, ref.repository) }]);
    const itemId = this.projectCache.get(raw.node_id)?.itemId ?? null;
    if (!option || !itemId) return null;
    await this.deps.client.setProjectColumn(this.projectMetaCache, itemId, option.id);
    const key = normalizeName(`${ref.repository}#${ref.number}`);
    this.passMoves.set(key, normalizeName(option.name));
    if (this.board) this.board.state = withColumn(this.board.state, `${ref.repository}#${ref.number}`, normalizeName(option.name));
    return option.name;
  }

  /**
   * CON-1778 (ui-ppc#144, CON-1610): when an agent blocks its task the card
   * goes to Blocked. When the task leaves blocked without a person touching
   * the card (a person answered on GitHub, unblockOnAnswer, or the agent
   * resumed), the card stayed in Blocked. dispatchQueued never wakes a card
   * in a human column, so the task sat in todo forever and only a person
   * dragging the card freed it. R10 protects a person's decision, so this
   * sweep releases only a Blocked the orchestrator App set itself (the last
   * writer of the status value is a Bot, not GitHub's built-in project
   * workflows) on an open card whose agent task is todo/in_progress, with no
   * person on the task or the card. The card goes to Ready. Admission and
   * the R08 ceiling decide when it is worked. A Blocked a person set, or any
   * Backlog card, is never touched.
   */
  private async sweepReleasedBlocked(): Promise<void> {
    const board = this.freshBoard();
    const project = this.deps.config.project;
    if (!board || !project || !outboundAllowed(this.deps.config) || !this.deps.config.writeBack.projectStatus) return;
    const candidates = new Set<string>();
    for (const item of board.state.items) {
      const task = item.task;
      if (item.state !== "open" || item.column !== "blocked" || !task || task.humanOwned) continue;
      // CON-1778: an unassigned todo task with a stage label (agent:<role>) is
      // still agent work: admission assigns it only after the card leaves Blocked.
      if (!task.assigneeRole && stageRoles(item.labels).length === 0) continue;
      // abc#732: a task that left blocked for in_review (a stage parked
      // on its own monitor, e.g. CON-1567 blocked -> in_review in 12 s) also
      // leaves the card stranded in Blocked, and R10 then drops every later
      // stage-label hand-off. It is released too, unless it is a frozen RC in
      // homologation (rc/* label), which is never sent back to Ready.
      const parkedInReview = task.status === "in_review" && !item.labels.some((l) => /^rc\//i.test(l));
      if (task.status !== "todo" && task.status !== "in_progress" && !parkedInReview) continue;
      if ((item.humanAssignees ?? []).length > 0) continue;
      candidates.add(normalizeName(`${item.repository}#${item.number}`));
      if (candidates.size >= BLOCKED_RELEASE_LIMIT) break;
    }
    if (candidates.size === 0) return;
    // paperclip#435: who set the status is GraphQL only; below the reserve the
    // sweep waits for a later pass (column moves keep the points left).
    if (!this.graphqlSweepAllowed("blocked release")) return;
    for (let offset = 0, page = 0; candidates.size > 0 && page < 100; page += 1, offset += 1000) {
      const batch = await this.links.list(1000, offset);
      if (batch.length === 0) break;
      for (const link of batch) {
        const key = normalizeName(`${link.repository}#${link.number}`);
        if (!candidates.has(key) || link.status === "unlinked") continue;
        candidates.delete(key);
        if (!this.deps.client.graphqlReadAllowed()) return;
        await this.safeOutbound(async () => {
          const raw = await this.deps.client.getIssue(link.repository, link.number);
          if (!raw?.node_id) return;
          const setter = await this.deps.client.projectStatusSetter(raw.node_id, project);
          if (!setter || normalizeName(setter.column) !== "blocked") return;
          if (!setter.isBot || !setter.login || normalizeName(setter.login) === "github-project-automation") return;
          link.baseSnapshot.stateName = setter.column;
          const moved = await this.outbound.machineMove(link, BOARD_COLUMNS.ready, true);
          if (!moved) return;
          await this.links.save(link);
          this.deps.ctx.logger.info("[plugin] board-machine released blocked", { companyId: this.deps.companyId, externalKey: link.externalKey, setBy: setter.login, column: moved, ruleId: "R10-human-columns-untouchable-in-review-frozen" });
        });
      }
    }
  }

  /**
   * paperclip#399 / R12 (CON-1818): only production lands in Done. When an
   * issue is closed, GitHub's built-in "Item closed" workflow moves its card
   * to Done; reopening it does not move it back (12 issues closed as not
   * planned and reopened at 03:33Z on 2026-12-29 sat in Done for ~16 h, out
   * of every queue, because nothing routes in Done). An open card in Done
   * without agent:devops:production whose Done was set by the built-in
   * workflow goes back to the column it came from. Working comes back as
   * Ready, so admission and the R08 ceiling decide when it is worked. A Done
   * a person or the App set, a card with a person on it, or one whose origin
   * is unknown, is never touched (R10).
   */
  private async sweepStrandedDone(): Promise<void> {
    const board = this.freshBoard();
    const project = this.deps.config.project;
    if (!board || !project || !outboundAllowed(this.deps.config) || !this.deps.config.writeBack.projectStatus) return;
    const candidates = new Map<string, { repository: string; number: number }>();
    for (const item of board.state.items) {
      if (item.state !== "open" || item.column !== BOARD_COLUMNS.done) continue;
      if (item.labels.some((l) => normalizeName(l) === PRODUCTION_LABEL)) continue;
      // CON-1866: a person on the card keeps it (R10), unless its stage is a
      // gate review of the person's delivery (R18): ui-tasks#12, ui-crm#159,
      // ui-support#15 and app-community#2407 sat in Done with agent:qa for 2 days.
      if (((item.humanAssignees ?? []).length > 0 && !gateReviewOfPerson(item)) || item.task?.humanOwned) continue;
      candidates.set(normalizeName(`${item.repository}#${item.number}`), { repository: item.repository, number: item.number });
      if (candidates.size >= STRANDED_DONE_LIMIT) break;
    }
    if (candidates.size === 0) return;
    // paperclip#435: the status history is GraphQL only (see sweepReleasedBlocked).
    if (!this.graphqlSweepAllowed("stranded Done")) return;
    // Most stranded cards have no task yet (the issue was never imported or
    // its task is done): the card moves either way; a linked one keeps its link in step.
    const linked = new Map<string, TaskLink>();
    for (let offset = 0, page = 0; linked.size < candidates.size && page < 100; page += 1, offset += 1000) {
      const batch = await this.links.list(1000, offset);
      if (batch.length === 0) break;
      for (const link of batch) {
        const key = normalizeName(`${link.repository}#${link.number}`);
        if (candidates.has(key) && link.status !== "unlinked") linked.set(key, link);
      }
    }
    for (const [key, ref] of candidates) {
      if (!this.deps.client.graphqlReadAllowed()) return;
      await this.safeOutbound(async () => {
        const raw = await this.deps.client.getIssue(ref.repository, ref.number);
        if (!raw?.node_id || raw.state !== "open") return;
        const history = await this.deps.client.projectStatusHistory(raw.node_id, project);
        if (!history || normalizeName(history.column ?? "") !== BOARD_COLUMNS.done) return;
        if (normalizeName(history.login ?? "") !== "github-project-automation") return;
        const previous = normalizeName(history.previous ?? "");
        if (!previous || previous === BOARD_COLUMNS.done) return;
        // paperclip#348 (CON-1558): an ungated card never goes back to In Review
        // (app-community#2407, ui-crm#159, ui-support#15 and ui-tasks#12 were
        // restored there on 01/01): it waits in Ready for the gate review (R18).
        const item = board.state.items.find((i) => normalizeName(`${i.repository}#${i.number}`) === key);
        const ungatedReview = previous === BOARD_COLUMNS.inReview && item !== undefined && inReviewWithoutGates(item, board.config);
        const target = previous === BOARD_COLUMNS.working || ungatedReview ? BOARD_COLUMNS.ready : history.previous!;
        const link = linked.get(key) ?? null;
        let moved: string | null = null;
        if (link) {
          link.baseSnapshot.stateName = history.column ?? "Done";
          moved = await this.outbound.machineMove(link, target);
          if (moved) await this.links.save(link);
        } else {
          this.projectMetaCache ??= await this.deps.client.projectMeta(project);
          const option = this.projectMetaCache.options.find((o) => normalizeName(o.name) === normalizeName(target));
          this.projectCache.delete(raw.node_id);
          await this.loadProjectStates([{ raw, repository: repositoryOf(raw, ref.repository) }]);
          const itemId = this.projectCache.get(raw.node_id)?.itemId ?? null;
          if (!option || !itemId) return;
          await this.deps.client.setProjectColumn(this.projectMetaCache, itemId, option.id);
          moved = option.name;
          this.passMoves.set(key, normalizeName(option.name));
          if (this.board) this.board.state = withColumn(this.board.state, `${ref.repository}#${ref.number}`, normalizeName(option.name));
        }
        if (!moved) return;
        this.deps.ctx.logger.info("[plugin] board-machine restored stranded done", { companyId: this.deps.companyId, externalKey: key, linked: link !== null, from: history.column, previous: history.previous, column: moved, ruleId: "R12-deploy-only-devops-production-to-done" });
      });
    }
  }

  /**
   * paperclip#435: closes the usage window of the connector's rate budget and
   * keeps it in the health (top operations by cost), for the sync log.
   */
  reportGitHubUsage(): NonNullable<ConnectorHealth["githubUsage"]> {
    const report = this.deps.client.budget.report();
    const usage = { ...report, at: this.nowIso(), byOperation: Object.fromEntries(Object.entries(report.byOperation).slice(0, 15)) };
    this.health.githubUsage = usage;
    const graphql = report.resources.graphql;
    if (graphql?.blockedUntil) this.health.warnings.push(`GitHub GraphQL refused; backing off until ${graphql.blockedUntil} (paperclip#435)`);
    return usage;
  }

  /** paperclip#435: an optional GraphQL sweep runs only above the reserve and outside a refusal backoff. */
  private graphqlSweepAllowed(sweep: string): boolean {
    if (this.deps.client.graphqlReadAllowed()) return true;
    this.health.warnings.push(`${sweep} sweep waits: GitHub GraphQL budget is below the reserve or in a refusal backoff (paperclip#435)`);
    return false;
  }

  /** A column move the plugin made: the cached board follows, so the next decision counts it. */
  boardMoved(link: TaskLink, column: string): void {
    this.passMoves.set(normalizeName(`${link.repository}#${link.number}`), normalizeName(column));
    if (this.board) this.board.state = withColumn(this.board.state, `${link.repository}#${link.number}`, normalizeName(column));
  }

  private defer(reason: string, key: string): void {
    const keys = this.deferred.get(reason) ?? [];
    keys.push(key);
    this.deferred.set(reason, keys);
  }

  /**
   * #311: groups the loose issues that enter an open column (to import or
   * promote) with their evident siblings. Returns the issues that wait for a
   * parent (entryKey); they are not imported in this pass.
   */
  private async groupPackages(entries: RawEntry[]): Promise<Set<string>> {
    const cfg = this.deps.config.packages;
    if (!cfg || cfg.grouping === "off" || this.deps.config.syncMode === "observer") return new Set();
    try {
      const triggers: RawEntry[] = [];
      for (const entry of entries) if (await this.isPackageTrigger(entry)) triggers.push(entry);
      // Creating the parent writes to GitHub: without outbound, only alert.
      const grouping = cfg.grouping === "create" && !outboundAllowed(this.deps.config) ? "alert" : cfg.grouping;
      const grouper = new PackageGrouper({
        ctx: this.deps.ctx,
        pluginId: this.deps.pluginId,
        companyId: this.deps.companyId,
        owner: this.deps.config.owner,
        config: { ...cfg, grouping },
        client: this.deps.client,
        warn: (message) => this.health.warnings.push(message),
        now: () => this.deps.now(),
      });
      const result = await grouper.run(triggers, entries);
      if (result.parents.length > 0) this.deps.ctx.logger.info("github packages created", { companyId: this.deps.companyId, parents: result.parents });
      // Only what is not imported yet waits for the parent: a linked sibling
      // keeps syncing (labels, columns), so a task in progress is not frozen.
      const held = new Set<string>();
      const byKey = new Map(entries.map((e) => [entryKey(e), e] as const));
      for (const key of result.held) {
        const member = byKey.get(key);
        if (member && !(await this.links.get(this.normalize(member).externalId))) held.add(key);
      }
      return held;
    } catch (error) {
      this.health.warnings.push(`package grouping failed: ${error instanceof Error ? error.message : String(error)}`);
      return new Set();
    }
  }

  /** #311: a loose, not yet imported issue entering an open column (to import or promote). */
  private async isPackageTrigger(entry: RawEntry): Promise<boolean> {
    if (!isLoose(entry.raw)) return false;
    const task = this.normalize(entry);
    if (!this.isCandidate(task)) return false;
    if (task.state.category !== "active" && !(await this.labelOpens(task))) return false;
    return !(await this.links.get(task.externalId));
  }

  /**
   * #311: the webhook path. A loose issue with evident siblings (series or the
   * same title in another repository) is not imported alone: it waits for the
   * next poll, which sees every repository and creates the parent. The webhook
   * never creates a parent itself. A batch (same author, few minutes) is only a
   * guess, so it goes on as before.
   */
  private async holdForPackage(entry: RawEntry): Promise<boolean> {
    const cfg = this.deps.config.packages;
    if (!cfg || cfg.grouping === "off" || this.deps.config.syncMode === "observer") return false;
    try {
      if (!(await this.isPackageTrigger(entry))) return false;
      const pool: RawEntry[] = [entry];
      const sameRepo = await this.deps.client.listIssues(entry.repository, { since: null, labels: this.deps.config.labels, state: "open" });
      pool.push(...sameRepo.map((raw) => ({ raw, repository: repositoryOf(raw, entry.repository) })));
      const phrase = (entry.raw.title ?? "").replace(/["\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      if (phrase.length > 0) {
        const qualifier = this.deps.config.project?.ownerType === "user" ? "user" : "org";
        const found = await this.deps.client.searchIssues(`"${phrase}" in:title is:issue is:open ${qualifier}:${this.deps.config.owner}`);
        pool.push(...found.map((raw) => ({ raw, repository: repositoryOf(raw, null) })).filter((e) => e.repository && this.inScope(e.repository)));
      }
      const unique = [...new Map(pool.map((e) => [entryKey(e), e] as const)).values()];
      const group = siblingsOf(entry, unique, cfg);
      if (!group || group.kind === "batch") return false;
      this.health.warnings.push(`packages: ${entryKey(entry)} waits for the next sync to enter with its ${group.members.length - 1} sibling(s)`);
      return true;
    } catch (error) {
      // Without the lookup the issue enters as before; the poll still groups the rest.
      this.health.warnings.push(`package lookup for ${entryKey(entry)} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * ControleOnline fork (#262): one Backlog package to Ready when the board is
   * idle; rule in backlog-promotion.ts. paperclip#385 runs first, on any board
   * load: agent-created children of an admitted parent join it (package-completion.ts).
   */
  async promoteBacklog(): Promise<string[]> {
    const host = this.promotionHost();
    const completed = await completeAdmittedPackages(host);
    return [...completed, ...(await promoteBacklog(host))];
  }

  /**
   * agents-brain-community#723: an open parent already in production
   * (agent:devops:production) whose last sub-issue closed is closed as
   * completed, with a comment. The settle path (#571) then closes its task.
   * A parent with an open child, or with an unchecked checklist item in its
   * body, stays open (rule in package-completion.ts). Every project poll lists
   * all open issues, so the parent is seen on the pass after the child closes.
   */
  private async closeDeliveredParents(entries: RawEntry[]): Promise<void> {
    if (!outboundAllowed(this.deps.config)) return;
    for (const entry of entries) {
      if (!deliveredParentComplete(entry.raw)) continue;
      const key = `${entry.repository}#${entry.raw.number}`;
      const total = entry.raw.sub_issues_summary?.total ?? 0;
      try {
        await this.deps.client.closeIssue(entry.repository, entry.raw.number);
        entry.raw.state = "closed";
        entry.raw.state_reason = "completed";
      } catch (error) {
        this.health.warnings.push(`delivered parent ${key}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      this.deps.ctx.logger.info("[plugin] delivered parent closed", { companyId: this.deps.companyId, externalKey: key, subIssues: total });
      await this.safeOutbound(() => this.deps.client.addComment(entry.repository, entry.raw.number,
        `Fechada como concluída em ${this.nowIso()} (UTC) pela regra automática do plugin: a entrega desta issue já está em produção (\`${PRODUCTION_LABEL}\`) e todas as ${total} sub-issues estão fechadas. Reabrir a issue a devolve ao fluxo.`));
    }
  }

  /**
   * paperclip#162 (agents-brain-community#407): closed deliveries in production
   * and documented get agent:manager, with no task and no wake; the Manager's
   * weekly routine closes the batch (rule in manager-closure.ts). One filtered
   * listing per repository; after the first pass only issues GitHub changed
   * since the last one (a label change bumps updated_at).
   */
  private async markManagerClosure(startedAt: Date): Promise<void> {
    if (!outboundAllowed(this.deps.config)) return;
    const previous = this.health.managerMarkCursor ? new Date(this.health.managerMarkCursor) : null;
    const since = previous && !Number.isNaN(previous.getTime())
      ? new Date(previous.getTime() - this.deps.config.pollOverlapMinutes * 60_000).toISOString()
      : null;
    let failed = false;
    let repositories: string[];
    try {
      repositories = await this.repositories();
    } catch (error) {
      this.health.warnings.push(`manager closure mark skipped: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const repository of repositories) {
      if (!this.inScope(repository)) continue;
      try {
        const raws = await this.deps.client.listIssues(repository, { since, labels: [CLOSURE_PRODUCTION_LABEL, DOCUMENTED_LABEL], state: "all" });
        for (const raw of raws) {
          if (!needsManagerMark(raw)) continue;
          const target = repositoryOf(raw, repository);
          await this.deps.client.addLabels(target, raw.number, [MANAGER_LABEL]);
          this.deps.ctx.logger.info("[plugin] marked for manager closure", { companyId: this.deps.companyId, externalKey: `${target}#${raw.number}` });
        }
      } catch (error) {
        failed = true;
        this.health.warnings.push(`manager closure mark ${repository}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // A failed repository keeps the cursor, so the next pass retries its window.
    if (!failed) this.health.managerMarkCursor = startedAt.toISOString();
  }

  /**
   * paperclip#385 item 3: a parent whose task an agent left in_review waiting
   * on its sub-issues goes back to todo, with a wake, once GitHub reports every
   * sub-issue closed. Only cards in an operational column (Ready/Working):
   * In Review, Deploy and human columns stay frozen (R10). Once per completed
   * set: link.packageDoneAt holds the sub-issue total it fired for.
   */
  private async wakeCompletedParents(entries: RawEntry[]): Promise<void> {
    const operational = new Set(this.deps.config.openStatuses.map(normalizeName));
    for (const entry of entries) {
      const summary = entry.raw.sub_issues_summary;
      const total = summary?.total ?? 0;
      if (total <= 0 || entry.raw.state !== "open") continue;
      try {
        const link = await this.links.get(String(entry.raw.id));
        if (!link?.issueId || link.status === "unlinked" || link.status === "paused") continue;
        const done = (summary?.completed ?? 0) >= total;
        const marker = String(total);
        if (!done) {
          if (link.packageDoneAt) {
            link.packageDoneAt = null;
            await this.links.save(link);
          }
          continue;
        }
        if (link.packageDoneAt === marker) continue;
        const column = normalizeName((entry.raw.node_id ? this.projectCache.get(entry.raw.node_id)?.column : null) ?? link.baseSnapshot.stateName ?? "");
        if (!operational.has(column)) continue;
        const issue = await this.deps.ctx.issues.get(link.issueId, this.deps.companyId);
        if (!issue || issue.status !== "in_review" || !issue.assigneeAgentId || issue.assigneeUserId) continue;
        const updated = await this.updateIssue(issue.id, { status: "todo" });
        link.baseSnapshot.paperclipStatus = "todo";
        link.packageDoneAt = marker;
        await this.links.save(link);
        await this.comment(issue.id, `Every sub-issue of GitHub ${link.externalKey} is closed (${total}/${total}). The package is complete: this task returns to todo so its stage can finish the parent.`);
        await this.wake(link, updated, "package_children_done");
      } catch (error) {
        this.health.warnings.push(`package parent ${entry.repository}#${entry.raw.number}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private promotionHost(): PromotionHost {
    return {
      config: this.deps.config, client: this.deps.client, logger: this.deps.ctx.logger, companyId: this.deps.companyId,
      now: () => this.nowIso(),
      warn: (message) => this.health.warnings.push(message),
      agents: () => this.agentList(),
      projectMeta: async (project) => (this.projectMetaCache ??= await this.deps.client.projectMeta(project)),
      remember: (nodeId, state) => this.projectCache.set(nodeId, state),
      inScope: (repository) => this.inScope(repository),
      outbound: (fn) => this.safeOutbound(fn),
    };
  }

  /**
   * Projects a Paperclip status change that reached no event. The harness
   * checks a task out (todo → in_progress) without an issue.updated event, so
   * without this the column stays in Ready until some later update.
   */
  private async catchUpStatus(externalTaskIds: Set<string>): Promise<void> {
    if (!outboundAllowed(this.deps.config) || !this.deps.config.writeBack.projectStatus) return;
    for (const externalTaskId of externalTaskIds) {
      const link = await this.links.get(externalTaskId);
      if (!link?.issueId) continue;
      try {
        await this.onIssueUpdated(link.issueId);
      } catch (error) {
        recordError(this.health, { ...errorOf(error), message: `project ${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
  }

  /**
   * agents-brain-community#654: with a project, the poll lists open issues
   * only, so a closed issue reached its task through the reconcile window
   * alone (reconcileBatchSize links a pass, rotating over every link): hours,
   * while the published task sat in todo/in_review with its agent. A link the
   * full open listing did not return, whose task is still open and whose last
   * snapshot was not already closed, is read back in the same pass, so the
   * close settles it (#571) right away. Bounded by reconcileBatchSize; a link
   * already seen closed, or in a deletion conflict, is left to the window.
   */
  private async refreshUnlisted(seen: Set<string>): Promise<Set<string>> {
    const refreshed = new Set<string>();
    const limit = this.deps.config.reconcileBatchSize;
    for (let offset = 0, page = 0; page < 100 && refreshed.size < limit; page += 1, offset += 1000) {
      const links = await this.links.list(1000, offset);
      if (links.length === 0) break;
      for (const link of links) {
        if (refreshed.size >= limit) break;
        if (!link.issueId || link.status === "unlinked" || link.status === "paused") continue;
        if (seen.has(link.externalTaskId) || !this.inScope(link.repository)) continue;
        if (link.baseSnapshot.stateCategory === "terminal") continue;
        if (link.conflicts.some((c) => c.status === "open" && c.kind === "deletion")) continue;
        const issue = await this.issue(link.issueId, true);
        if (!issue || CLOSED.has(issue.status)) continue;
        try {
          await this.refreshLink(link);
          refreshed.add(link.externalTaskId);
        } catch (error) {
          recordError(this.health, { ...errorOf(error), message: `${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
        }
      }
    }
    return refreshed;
  }

  async reconcile(skip: Set<string>): Promise<number> {
    const all = (await this.links.list()).filter((l) => l.status !== "unlinked" && l.status !== "paused" && !skip.has(l.externalTaskId));
    if (all.length === 0) {
      this.health.lastReconcileAt = this.nowIso();
      return 0;
    }
    const size = this.deps.config.reconcileBatchSize;
    const start = this.health.reconcileCursor % all.length;
    const window = [...all.slice(start), ...all.slice(0, start)].slice(0, size);
    this.health.reconcileCursor = (start + window.length) % all.length;
    let count = 0;
    for (const link of window) {
      try {
        await this.refreshLink(link);
        count += 1;
      } catch (error) {
        recordError(this.health, { ...errorOf(error), message: `${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
    this.health.lastReconcileAt = this.nowIso();
    return count;
  }

  /** Reads one linked GitHub issue back and applies it, as a reconcile pass does. */
  async refreshLink(link: TaskLink): Promise<void> {
    const raw = await this.deps.client.getIssue(link.repository, link.number);
    if (!raw || String(raw.id) !== link.externalTaskId) {
      await this.markDeleted(link);
      return;
    }
    // #266: a renamed repository answers under its new name; the entry
    // carries it so the link, external key and URL move to it.
    const entry = { raw, repository: repositoryOf(raw, link.repository) };
    await this.loadProjectStates([entry]);
    // Reconcile always runs the full pass: it repairs drift on the
    // Paperclip side, which never changes the GitHub revision.
    await this.applyEntry(entry, false, true);
    const fresh = await this.links.get(link.externalTaskId);
    if (fresh) {
      fresh.lastReconcileAt = this.nowIso();
      await this.links.save(fresh);
    }
  }

  async applyEntry(entry: RawEntry, fromCandidates: boolean, force = false): Promise<ApplyOutcome> {
    let task = this.normalize(entry);
    const link = await this.links.get(task.externalId);
    if (link) return this.updateLinked(link, task, force);
    // Only a status that opens a task creates one, or a label rule (#131).
    if (!fromCandidates || !this.isCandidate(task)) return "skipped";
    if (task.state.category !== "active" && !(await this.labelOpens(task))
      && !this.isDeployRoute(task, resolveRoute(task, this.deps.config, await this.agentList()))) return "skipped";
    if (this.deps.config.syncMode === "observer") return "skipped";
    // #311 item 2: with executeAsOne the parent's task carries the child.
    if (this.deps.config.packages?.executeAsOne && entry.raw.parent_issue_url) {
      this.defer("packaged_in_parent", task.externalKey ?? `${entry.repository}#${entry.raw.number}`);
      return "skipped";
    }
    // #268: a task without UI is classified on admission. Admission and routing
    // see the not-applicable label right away, so the task queues for its real
    // first stage instead of the last one (Design/UX). The label is written to
    // GitHub only when the task is actually imported.
    const designNa = this.designNotApplicable(task);
    if (designNa) task = withDesignLabel(task, designPolicyOf(this.deps.config));
    const deferral = await this.admissionDeferral(task);
    if (deferral) {
      const keys = this.deferred.get(deferral) ?? [];
      keys.push(task.externalKey ?? `${task.envelope.repository}#${task.envelope.number}`);
      this.deferred.set(deferral, keys);
      return "skipped";
    }
    const outcome = await this.importTask(task, designNa);
    // paperclip#348: an admission takes a slot until the next board read sees it.
    if (this.board && (outcome === "created" || outcome === "linked_existing")) this.board.admitted += 1;
    return outcome;
  }

  /** Place of the agent in admission.stages (lower first); agents outside the list are not gated. */
  private stageRank(agentId: string | null | undefined, agents: RoutableAgent[]): number {
    if (!agentId) return Number.POSITIVE_INFINITY;
    const index = this.deps.config.admission.stages.findIndex((s) => findAgentByName(agents, s)?.id === agentId);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  }

  /** Rank of the task in admission.priority (lower first); unmatched tasks come last. */
  priorityRank(task: ExternalTask): number {
    const priority = this.deps.config.admission.priority;
    const title = normalizeName(task.title);
    const repository = normalizeName(task.envelope.repository ?? "");
    // paperclip#454: a configured Portuguese flow label matches its English label
    // (labels are read in English); the title still matches the word as given.
    const index = priority.findIndex((p) => task.labels.includes(englishFlowLabel(p) ?? p) || title.includes(p) || repository === p);
    return index === -1 ? priority.length : index;
  }

  /** paperclip#384: the issue already waits to ship (gates complete or In Review). */
  private waitingToShip(task: ExternalTask): boolean {
    const column = normalizeName(task.envelope.projectColumn ?? "");
    return column === "in review" || gatesComplete(task.labels, this.deps.config.design);
  }

  /**
   * paperclip#384: admission rank of every listed issue once dependencies are
   * counted. Edges: native blocked_by, sub-issue -> parent, and the agents'
   * marks ("Depende de owner/repo#N", "Production stays on hold until ...") in
   * the body, plus the comments of issues that wait to ship. A mark found on a
   * waiting issue also gets the native blocked_by relation on GitHub, so the
   * dependency shows on the board and survives edits to the comment.
   */
  private async dependencyRanks(entries: RawEntry[], tasks: ExternalTask[]): Promise<Map<string, number>> {
    const owner = this.deps.config.owner;
    const byKey = new Map(entries.map((entry) => [dependencyKeyOf(entry), entry]));
    const edges: BlockingEdges = new Map();
    const nodes = entries.map((entry, i) => ({ key: dependencyKeyOf(entry), rank: this.priorityRank(tasks[i]!), waiting: this.waitingToShip(tasks[i]!) }));
    let nativeWrites = 0;
    for (const [i, entry] of entries.entries()) {
      const node = nodes[i]!;
      const parent = entry.raw.parent_issue_url ? /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(entry.raw.parent_issue_url) : null;
      if (parent) addEdge(edges, node.key, refKey({ repository: parent[1]!, number: Number(parent[2]) }));
      const native = new Set<string>();
      if ((entry.raw.issue_dependencies_summary?.total_blocked_by ?? 0) > 0) {
        for (const blocker of await this.deps.client.listBlockedBy(entry.repository, entry.raw.number)) {
          const key = refKey({ repository: repositoryOf(blocker, entry.repository), number: blocker.number });
          native.add(key);
          if (blocker.state !== "closed") addEdge(edges, key, node.key);
        }
      }
      const refs = parseDependencyRefs(entry.raw.body, owner);
      if (node.waiting) refs.push(...await this.commentDependencyRefs(entry));
      for (const ref of refs) {
        const key = refKey(ref);
        if (key === node.key) continue;
        addEdge(edges, key, node.key);
        if (node.waiting && !native.has(key) && nativeWrites < MAX_NATIVE_DEPENDENCY_WRITES) {
          if (await this.linkNativeBlocker(entry, ref, byKey.get(key) ?? null)) nativeWrites += 1;
        }
      }
    }
    return inheritedRanks(nodes, edges);
  }

  /** paperclip#384: dependency marks in the comments, cached per issue revision. */
  private async commentDependencyRefs(entry: RawEntry): Promise<IssueRef[]> {
    const scope = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "github-issues", stateKey: `dependency-marks:v1:${dependencyKeyOf(entry)}` };
    const cached = await this.deps.ctx.state.get(scope) as { updatedAt?: string; refs?: IssueRef[] } | null;
    if (cached && cached.updatedAt === entry.raw.updated_at && Array.isArray(cached.refs)) return cached.refs;
    const comments = await this.deps.client.listComments(entry.repository, entry.raw.number, 300);
    const found = new Map<string, IssueRef>();
    for (const comment of comments) for (const ref of parseDependencyRefs(comment.body, this.deps.config.owner)) found.set(refKey(ref), ref);
    const refs = [...found.values()];
    await this.deps.ctx.state.set(scope, { updatedAt: entry.raw.updated_at ?? null, refs });
    return refs;
  }

  /** paperclip#384: creates the native blocked_by once per pair; returns whether it wrote. */
  private async linkNativeBlocker(entry: RawEntry, ref: IssueRef, listed: RawEntry | null): Promise<boolean> {
    const scope = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "github-issues", stateKey: `dependency-native:v1:${dependencyKeyOf(entry)}<-${refKey(ref)}` };
    if (await this.deps.ctx.state.get(scope)) return false;
    let outcome = "linked";
    try {
      const blocker = listed?.raw ?? await this.deps.client.getIssue(ref.repository, ref.number);
      if (!blocker || blocker.state === "closed") outcome = "skipped";
      else await this.deps.client.addBlockedBy(entry.repository, entry.raw.number, blocker.id);
    } catch (error) {
      // 422 = the relation already exists; anything else is not retried every poll.
      outcome = error instanceof GitHubError && error.status === 422 ? "linked" : "failed";
      if (outcome === "failed") this.health.warnings.push(`blocked_by ${entry.repository}#${entry.raw.number} <- ${ref.repository}#${ref.number} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.deps.ctx.state.set(scope, outcome);
    return outcome === "linked";
  }

  /**
   * Open work that is actually alive (#280): a todo task, or an in_progress
   * task with a live execution/checkout. An in_progress task nobody is
   * running (agent in error, run lost) used to count as a busy stage and
   * froze admission for every later agent.
   */
  private async liveOpen(agentId: string, limit: number, countIdleInProgress = false): Promise<Issue[]> {
    const companyId = this.deps.companyId;
    // A todo parked on a future monitor is not live work: it must not occupy
    // the agent queue or the global Working cap while it waits (#203).
    const now = Date.now();
    const todo: Issue[] = [];
    for (const i of await this.deps.ctx.issues.list({ companyId, assigneeAgentId: agentId, status: "todo", limit: Math.max(limit, 100) })) {
      if (todo.length >= limit) break;
      if (isParkedOnMonitor(i, now)) continue;
      // agents-brain-community#678: a todo held by a recovery action cannot
      // run until a person resolves it, so it holds no queue or Working slot.
      if (isExecutionHeld(i)) continue;
      // agents-brain-community#691: a todo whose card sits in a human column
      // (Backlog/Blocked/In Review) is never dispatched (dispatchQueued), so
      // it must not fill the agent queue either: five such cards froze
      // Developer, CTO and Design/UX in agent_queue_full with Working 1/5.
      const link = await this.links.getByIssue(i.id);
      if (link && HUMAN_HOLD_COLUMNS.has(normalizeName(link.baseSnapshot.stateName ?? ""))) continue;
      todo.push(i);
    }
    if (todo.length >= limit) return todo;
    const inProgress = await this.deps.ctx.issues.list({ companyId, assigneeAgentId: agentId, status: "in_progress", limit });
    // The global cap counts the Working column: once Working, a task stays
    // Working until In Review, so an in_progress task between gates counts
    // even with no live run. Stage/agent liveness keeps the #280 rule.
    const running = countIdleInProgress ? inProgress : inProgress.filter((i) => i.executionRunId || i.checkoutRunId);
    return [...todo, ...running].slice(0, limit);
  }

  private agentDown(agent: RoutableAgent | null | undefined): boolean {
    return !agent || agent.status === "error" || agent.status === "paused" || agent.status === "terminated";
  }

  /**
   * Why a new task is not admitted now, or null. While the exclusive agent has
   * live work no other agent receives a new task; an agent with
   * maxOpenPerAgent live open tasks receives no more. maxWorking caps the
   * Working column plus live tasks that can still enter it (workingOccupancy);
   * Deploy and the exclusive agent bypass that global cap. With stageGate
   * "pipeline" an earlier stage with live work also holds later stages; with "priority" stages only order
   * admission and dispatch, so each agent holds its own task in parallel
   * (#280). A deferred task stays in GitHub and is tried again on the next
   * poll; running work is never cancelled.
   */
  /** agents-brain-community#595: an open card in Deploy / Deploy HLG that a project_column rule routes. */
  private isDeployRoute(task: ExternalTask, route: RoutingDecision): boolean {
    return route.ruleKind === "project_column" && !!route.agentId && task.state.category !== "terminal"
      && DEPLOY_COLUMNS.has(normalizeName(task.envelope.projectColumn ?? ""));
  }

  /** The link sits in a release column the rule routes (stored state, for dispatch). */
  private linkInDeploy(link: TaskLink): boolean {
    return link.routing.ruleKind === "project_column" && link.baseSnapshot.stateCategory !== "terminal"
      && DEPLOY_COLUMNS.has(normalizeName(link.baseSnapshot.stateName ?? ""));
  }

  /**
   * Issue ids whose stored project column is Working, routed to anyone but the
   * exclusive agent (#203). Memoized per poll/hint/dispatch: admission asks
   * once per Ready candidate and the link store has no column filter. A card
   * that moves during the pass stays counted once (see workingOccupancy).
   */
  /**
   * paperclip#348: whether a finished task's card already left the board, so
   * its stored Working column is stale. The inbound poll does not read closed
   * issues again, and the hand-off that moves a card to Done does not rewrite
   * the stored column, so a closed (or deleted) issue kept its Working slot for
   * good. Asked only for done/cancelled tasks still stored in Working; a done
   * task whose issue is still open keeps its slot until its card moves.
   */
  private async leftBoard(link: TaskLink | undefined): Promise<boolean> {
    if (!link) return false;
    if (link.baseSnapshot.stateCategory === "terminal") return true;
    if (link.expectedExternalState && normalizeName(link.expectedExternalState) === "closed") return true;
    const raw = await this.deps.client.getIssue(link.repository, link.number).catch(() => undefined);
    if (raw === undefined) return false;
    return raw === null || raw.state === "closed";
  }

  private async workingIssueIds(exclusiveId: string | null): Promise<Set<string>> {
    // The age bound covers any path that reaches admission without a reset.
    if (this.workingSnapshot && Date.now() - this.workingSnapshotAt < WORKING_SNAPSHOT_MS) return this.workingSnapshot;
    const ids = new Set<string>();
    const linkOf = new Map<string, TaskLink>();
    for (let offset = 0, page = 0; page < 100; page += 1, offset += 1000) {
      const links = await this.links.list(1000, offset);
      if (links.length === 0) break;
      for (const link of links) {
        if (!link.issueId || link.status === "unlinked") continue;
        if (exclusiveId && link.routing.agentId === exclusiveId) continue;
        if (normalizeName(link.baseSnapshot.stateName ?? "") === "working") {
          ids.add(link.issueId);
          linkOf.set(link.issueId, link);
        }
      }
    }
    // paperclip#348: a todo parked on a future monitor is not live work, so it
    // occupies neither the cap nor the queue, even with its card in Working.
    // A tracker card waiting on its sub-issues used to hold a slot those
    // sub-issues needed to enter Working: a deadlock.
    const now = Date.now();
    for (const id of [...ids]) {
      const issue = await this.issue(id, true);
      if (issue && isParkedOnMonitor(issue, now)) ids.delete(id);
      else if (issue && (issue.status === "done" || issue.status === "cancelled") && (await this.leftBoard(linkOf.get(id)))) ids.delete(id);
    }
    this.workingSnapshot = ids;
    this.workingSnapshotAt = Date.now();
    return ids;
  }

  /**
   * Occupancy of the global maxWorking cap (#203), the deduplicated union of:
   * (a) every card whose stored column is Working, whatever its internal
   *     status (done, blocked): it occupies the visible column until the
   *     projection/hand-off moves it out. A todo parked on a future monitor
   *     is the exception: it waits, so it holds no slot (paperclip#348); so
   *     is a done/cancelled task whose issue is closed or gone (leftBoard);
   * (b) a live todo/in_progress task outside Working that can still wake into
   *     Working. Deploy / Deploy HLG (any ruleKind), Backlog, Blocked,
   *     In Review and Done never count; a Ready done/blocked/parked task is
   *     not live, so it does not count either.
   * The exclusive agent (SysAdmin) is outside the cap in both groups. The
   * todo tasks of (b) are also returned as queued so dispatch can order them.
   * Stops reading once the total reaches limit.
   */
  private async workingOccupancy(agents: RoutableAgent[], limit: number): Promise<{ total: number; queued: { issue: Issue; agent: RoutableAgent }[] }> {
    const { exclusiveAgent } = this.deps.config.admission;
    const exclusiveId = exclusiveAgent ? findAgentByName(agents, exclusiveAgent)?.id ?? null : null;
    const working = await this.workingIssueIds(exclusiveId);
    let total = working.size;
    const queued: { issue: Issue; agent: RoutableAgent }[] = [];
    const seen = new Set<string>();
    for (const agent of agents) {
      if (total >= limit) break;
      if (seen.has(agent.id) || agent.id === exclusiveId) continue;
      seen.add(agent.id);
      for (const issue of await this.liveOpen(agent.id, limit, true)) {
        if (working.has(issue.id)) continue;
        // Only an imported GitHub task can enter the Working column.
        const link = await this.links.getByIssue(issue.id);
        if (!link) continue;
        if (NOT_WORKING_COLUMNS.has(normalizeName(link.baseSnapshot.stateName ?? ""))) continue;
        if (issue.status === "todo") queued.push({ issue, agent });
        total += 1;
        if (total >= limit) break;
      }
    }
    return { total, queued };
  }

  /**
   * Dispatch slot for a task outside Working (#203): it wakes only if Working,
   * in_progress work outside it, the queued todo tasks dispatch serves before
   * it (stage, agent name, creation) and the task itself stay within
   * maxWorking. Queued tasks behind it do not count, so the head of the queue
   * always moves: counting the whole queue would freeze it for good once it
   * is above the cap (cap lowered, older admissions). A task woken earlier
   * that is still todo stays ahead in the order, so it keeps its slot.
   */
  private async dispatchFits(agents: RoutableAgent[], agent: RoutableAgent, task: Issue, maxWorking: number): Promise<boolean> {
    const key = (a: RoutableAgent, i: Issue) => [this.stageRank(a.id, agents), a.name, createdMs(i)] as const;
    const before = (x: readonly [number, string, number], y: readonly [number, string, number]) =>
      (x[0] === y[0] ? 0 : x[0] < y[0] ? -1 : 1) || x[1].localeCompare(y[1]) || x[2] - y[2];
    const mine = key(agent, task);
    const { total, queued } = await this.workingOccupancy(agents, 1000);
    const behind = queued.filter((q) => q.issue.id === task.id || before(key(q.agent, q.issue), mine) >= 0).length;
    return total - behind + 1 <= maxWorking;
  }

  private async admissionDeferral(task: ExternalTask): Promise<"exclusive_agent_busy" | "agent_queue_full" | "earlier_stage_busy" | "working_limit" | null> {
    const { maxOpenPerAgent, maxWorking, exclusiveAgent, stages, stageGate } = this.deps.config.admission;
    if (!maxOpenPerAgent && !maxWorking && !exclusiveAgent && stages.length === 0) return null;
    const agents = await this.agentList();
    const route = resolveRoute(task, this.deps.config, agents);
    if (!route.agentId) return null;
    // #595: the human authorized this publication; no limit, stage gate or exclusive agent holds it.
    if (this.isDeployRoute(task, route)) return null;
    const companyId = this.deps.companyId;
    const exclusive = exclusiveAgent ? findAgentByName(agents, exclusiveAgent) : null;
    // paperclip#348 cut-over: the ceiling is the machine's occupancy (whole
    // Working column, reserved Ready, monitors and SysAdmin out, R08) plus the
    // cards admitted since that read. Without a fresh read, the legacy count.
    const board = this.freshBoard();
    const occupied = async () => (board ? occupancy(board.state, board.config) + board.admitted : (await this.workingOccupancy(agents, maxWorking!)).total);
    // paperclip#451: the priority lane (SysAdmin > Manager > CTO) is outside
    // the ceiling and runs one execution at a time; its head is never held.
    const boardRole = board ? board.roles.get(route.agentId) ?? null : null;
    if (board && boardRole && outsideCeiling(boardRole, board.config)) {
      if (laneHeldRole(boardRole, board.config) && (board.laneAdmitted || laneExecuting(board.state, board.config))) return "exclusive_agent_busy";
      if (board.config.priorityLane.some((r) => r === boardRole)) board.laneAdmitted = true;
    } else if (maxWorking && route.agentId !== exclusive?.id && (await occupied()) >= maxWorking) {
      const stage = stages.length > 0 ? this.stageRank(route.agentId, agents) : Number.POSITIVE_INFINITY;
      if (Number.isFinite(stage)) this.stageWaiting = Math.min(this.stageWaiting, stage);
      return "working_limit";
    }
    const stage = stages.length > 0 ? this.stageRank(route.agentId, agents) : Number.POSITIVE_INFINITY;
    if (stageGate === "pipeline" && Number.isFinite(stage)) {
      // A candidate of an earlier stage is waiting this poll: it goes first.
      if (this.stageWaiting < stage) return "earlier_stage_busy";
      for (const name of stages.slice(0, stage)) {
        const earlier = findAgentByName(agents, name);
        if (!earlier || earlier.id === route.agentId || this.agentDown(earlier)) continue;
        if ((await this.liveOpen(earlier.id, 1)).length > 0) {
          this.stageWaiting = Math.min(this.stageWaiting, stage);
          return "earlier_stage_busy";
        }
      }
    }
    const reason = await this.agentDeferral(route.agentId, agents, companyId, maxOpenPerAgent, exclusiveAgent);
    if (reason && Number.isFinite(stage)) this.stageWaiting = Math.min(this.stageWaiting, stage);
    return reason;
  }

  private async agentDeferral(agentId: string, agents: RoutableAgent[], companyId: string, maxOpenPerAgent: number | null, exclusiveAgent: string | null): Promise<"exclusive_agent_busy" | "agent_queue_full" | null> {
    void companyId;
    if (exclusiveAgent) {
      const gate = findAgentByName(agents, exclusiveAgent);
      if (gate && gate.id !== agentId && !this.agentDown(gate)) {
        const running = (await this.deps.ctx.issues.list({ companyId: this.deps.companyId, assigneeAgentId: gate.id, status: "in_progress", limit: 5 }))
          .some((i) => i.executionRunId || i.checkoutRunId);
        if (running) return "exclusive_agent_busy";
      }
    }
    if (maxOpenPerAgent && (await this.liveOpen(agentId, maxOpenPerAgent)).length >= maxOpenPerAgent) {
      return "agent_queue_full";
    }
    return null;
  }

  /**
   * Dispatch (#280): wake idle agents that already hold a todo task, in stage
   * order, so an admitted queue moves without waiting for a GitHub change or
   * a manual wake. One task per agent; while the exclusive agent has live
   * work only it is woken. Human columns (Backlog/Blocked/In Review) are
   * never dispatched.
   */
  /**
   * What the dispatch wake would tell the agent (#275): labels and GitHub
   * assignees (signalFingerprint), column, human comment count and the
   * Paperclip assignee.
   *
   * abc#630: only signals a person can cause count. GitHub updated_at moves
   * with the plugin's own notes and every Ready<->Working hand-on the plugin
   * writes when a run starts or ends, so including it (or the raw column, or
   * echo comments) re-woke the same agent every poll with "nothing new".
   * Ready and Working are one token for the same reason; Deploy, In Review
   * and the other columns still count as a change.
   */
  private dispatchFingerprint(link: TaskLink, issue: Issue): string {
    const column = normalizeName(link.baseSnapshot.stateName ?? "");
    return JSON.stringify([
      link.signalFingerprint ?? link.routing.fingerprint,
      column === "ready" || column === "working" ? "active" : column,
      link.humanCommentCount ?? 0,
      issue.assigneeAgentId ?? null,
    ]);
  }

  private async dispatchQueued(): Promise<void> {
    if (!this.deps.config.admission.dispatchOnPoll || this.deps.config.runMode !== "symphony_compatible") return;
    const agents = await this.agentList();
    // Columns moved during the poll: read the Working column again (#203).
    this.workingSnapshot = null;
    const { exclusiveAgent, maxWorking } = this.deps.config.admission;
    const gate = exclusiveAgent ? findAgentByName(agents, exclusiveAgent) : null;
    const exclusiveBusy = gate && !this.agentDown(gate) && (await this.liveOpen(gate.id, 1)).length > 0;
    const ordered = [...agents].sort((a, b) => this.stageRank(a.id, agents) - this.stageRank(b.id, agents) || a.name.localeCompare(b.name));
    const pipeline = this.deps.config.admission.stageGate === "pipeline";
    for (const agent of ordered) {
      // Pipeline: an agent in the stage list that is running, holds in_progress
      // work or has a queue holds every later stage; one wake per poll.
      const gated = pipeline && Number.isFinite(this.stageRank(agent.id, agents));
      if (this.agentDown(agent)) continue;
      if (agent.status === "running") {
        if (gated) return;
        continue;
      }
      const open = await this.liveOpen(agent.id, 100);
      // #595: tasks in Deploy / Deploy HLG go first and are dispatched even
      // while the agent holds another task, or the exclusive agent works.
      const deployIds = new Set<string>();
      for (const i of open) {
        if (i.status !== "todo") continue;
        const l = await this.links.getByIssue(i.id);
        if (l && this.linkInDeploy(l)) deployIds.add(i.id);
      }
      if (exclusiveBusy && gate && agent.id !== gate.id && deployIds.size === 0) continue;
      if (open.some((i) => i.status === "in_progress") && deployIds.size === 0) {
        if (gated) return;
        continue;
      }
      const todo = open
        .filter((i) => i.status === "todo")
        .sort((a, b) => Number(deployIds.has(b.id)) - Number(deployIds.has(a.id)) || createdMs(a) - createdMs(b));
      // #595: every Deploy card of this agent is published together, so the
      // batch gets one wake (its oldest card) and the other cards none.
      if (deployIds.size > 0 && (await this.wakeDeployBatch(agent)) === "queued") {
        if (gated) return;
        continue;
      }
      for (const next of todo) {
        if (deployIds.has(next.id)) continue;
        // Direct lookup per task: listing every link is paginated by the host
        // and silently dropped older queues from dispatch (#280).
        const link = await this.links.getByIssue(next.id);
        if (!link) continue;
        if (HUMAN_HOLD_COLUMNS.has(normalizeName(link.baseSnapshot.stateName ?? ""))) continue;
        // Dispatch must not create a new Working entry above the global cap
        // (#203): waking a task outside Working hand-ons it into Working
        // (dispatchFits). A task already in Working may always wake so the
        // column drains; the exclusive agent (SysAdmin) and Deploy bypass it.
        if (maxWorking && agent.id !== gate?.id
          && normalizeName(link.baseSnapshot.stateName ?? "") !== "working"
          && !(await this.dispatchFits(agents, agent, next, maxWorking))) {
          this.deps.ctx.logger.info("github dispatch held by working limit", { companyId: this.deps.companyId, agent: agent.name, externalKey: link.externalKey, issue: next.identifier ?? next.id, maxWorking });
          continue;
        }
        // Nothing changed on GitHub (or in the assignment) since the last
        // dispatch wake: the agent would only run empty (#275).
        const fingerprint = this.dispatchFingerprint(link, next);
        if (link.lastDispatchFingerprint === fingerprint) continue;
        // abc#630: a link already woken under the old 5-field fingerprint
        // adopts the new one without a wake, so the upgrade does not re-wake
        // every queued task once.
        if (legacyDispatchFingerprint(link.lastDispatchFingerprint)) {
          link.lastDispatchFingerprint = fingerprint;
          await this.links.save(link);
          continue;
        }
        this.deps.ctx.logger.info("github dispatch wake", { companyId: this.deps.companyId, agent: agent.name, externalKey: link.externalKey, issue: next.identifier ?? next.id });
        const queued = await this.wake(link, next, `github_dispatch_poll:${new Date(next.updatedAt).toISOString()}`);
        if (queued) link.lastDispatchFingerprint = fingerprint;
        await this.links.save(link);
        // The host can refuse to queue a wake without an error (runId null:
        // e.g. a task held by execution reconciliation). That task must not
        // poison the agent queue forever: try the next todo task (#280).
        if (queued) break;
        this.deps.ctx.logger.info("github dispatch wake not queued; trying next task", { companyId: this.deps.companyId, agent: agent.name, externalKey: link.externalKey, issue: next.identifier ?? next.id });
      }
      if (gated) {
        if (todo.length > 0) return;
      }
    }
  }

  async applyHint(hint: WebhookHint): Promise<ApplyOutcome> {
    let target = hint.repository && hint.number ? { repository: hint.repository, number: hint.number } : null;
    if (!target && hint.nodeId) target = await this.deps.client.issueByNodeId(hint.nodeId);
    if (!target || !this.inScope(target.repository)) return "skipped";
    const raw = await this.deps.client.getIssue(target.repository, target.number);
    if (!raw) return "skipped";
    const entry = { raw, repository: repositoryOf(raw, target.repository) };
    if (raw.node_id) this.projectCache.delete(raw.node_id);
    await this.loadProjectStates([entry]);
    this.stageWaiting = Number.POSITIVE_INFINITY;
    this.workingSnapshot = null;
    if (await this.holdForPackage(entry)) return "skipped";
    const outcome = await this.applyEntry(entry, true, true);
    await this.flushDeployBatches();
    return outcome;
  }

  private async findExistingIssue(task: ExternalTask): Promise<Issue | null> {
    const found = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, originId: this.originId(task.externalId), limit: 1 });
    return found[0] ?? null;
  }

  private initialStatus(task: ExternalTask, route?: RoutingDecision): Issue["status"] {
    if (this.deps.config.runMode !== "symphony_compatible") return "backlog";
    if (task.state.category === "active") return "todo";
    if (route && this.isDeployRoute(task, route)) return "todo";
    // #131: a label route activates the imported task like an open column.
    return this.deps.config.labelsWake && route && LABEL_ROUTES.has(route.ruleKind) && task.state.category !== "terminal" ? "todo" : "backlog";
  }

  /**
   * Applies the panel's delivery and reviewer agents to imported issues that
   * are open and not started. An issue moves to the delivery agent only while
   * it still sits with the agent the default route or the triage fallback gave
   * it, or when that agent is gone (missing, paused, terminated), so its issues
   * were handed over. Rule-routed and hand-assigned issues stay put. With no
   * delivery agent, triage-fallback issues follow the triage agent. It is idempotent: the
   * host replays configChanged on every worker start. To respect one active
   * issue per agent, it wakes at most one moved issue per agent, and only when
   * that agent has no issue in progress.
   */
  async applyAssignmentConfig(): Promise<{ reassigned: number; reviewersSet: number; woken: number }> {
    const agents = await this.agentList();
    const delivery = resolveDeliveryAgent(this.deps.config, agents);
    const triage = isAgentUnavailable(agents, this.deps.config.triageAgentId) ? null : this.deps.config.triageAgentId;
    const moved = new Map<string, Array<{ link: TaskLink; issue: Issue }>>();
    let reassigned = 0;
    let reviewersSet = 0;
    for (const link of await this.links.list()) {
      if (link.status === "unlinked") continue;
      const issue = await this.issue(link.issueId);
      if (!issue || !NOT_STARTED.has(issue.status) || issue.checkoutRunId || issue.executionRunId) continue;
      const patch: Parameters<PluginContext["issues"]["update"]>[1] = {};
      let assignee = issue.assigneeAgentId ?? null;
      const target = delivery ?? (link.routing.ruleKind === "triage_fallback" ? triage : null);
      const defaultHolder = assignee === link.routing.agentId || isAgentUnavailable(agents, link.routing.agentId);
      if (target && assignee !== target && DEFAULT_ROUTES.has(link.routing.ruleKind) && defaultHolder) {
        patch.assigneeAgentId = target;
        assignee = target;
      }
      const current = reviewerIds(issue);
      const reviewer = resolveReviewer(this.deps.config, agents, assignee);
      for (const warning of reviewer.warnings) if (!this.health.warnings.includes(warning)) this.health.warnings.push(warning);
      if (reviewer.agentId && (current.length !== 1 || current[0] !== reviewer.agentId)) patch.reviewerAgentId = reviewer.agentId;
      else if (!reviewer.agentId && assignee && current.includes(assignee)) patch.reviewerAgentId = null;
      if (Object.keys(patch).length === 0) continue;
      const updated = await this.updateIssue(issue.id, patch);
      if (patch.assigneeAgentId) {
        reassigned += 1;
        const asDelivery = patch.assigneeAgentId === delivery;
        link.routing = { ...link.routing, ruleKind: asDelivery ? "default_route" : "triage_fallback", agentId: patch.assigneeAgentId };
        const name = agents.find((a) => a.id === patch.assigneeAgentId)?.name ?? patch.assigneeAgentId;
        await this.comment(issue.id, `Reassigned to ${name}: it is the ${asDelivery ? "delivery" : "triage"} agent in the connector settings.`);
        const list = moved.get(patch.assigneeAgentId) ?? [];
        list.push({ link, issue: updated });
        moved.set(patch.assigneeAgentId, list);
      }
      if (patch.reviewerAgentId !== undefined) reviewersSet += 1;
      await this.links.save(link);
    }
    let woken = 0;
    for (const [agentId, entries] of moved) {
      const active = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, assigneeAgentId: agentId, status: "in_progress", limit: 1 });
      if (active.length > 0) continue;
      const first = entries.find((e) => e.issue.status === "todo");
      if (!first) continue;
      await this.wake(first.link, first.issue, "connector_reassigned");
      await this.links.save(first.link);
      woken += 1;
    }
    return { reassigned, reviewersSet, woken };
  }

  /** The configured reviewer for a task the given agent executes, if any. */
  private async reviewerFor(assigneeAgentId: string | null): Promise<string | undefined> {
    const reviewer = resolveReviewer(this.deps.config, await this.agentList(), assigneeAgentId);
    for (const warning of reviewer.warnings) if (!this.health.warnings.includes(warning)) this.health.warnings.push(warning);
    return reviewer.agentId ?? undefined;
  }

  /** #131: an open issue a label rule routes opens a task, like an open column. */
  private async labelOpens(task: ExternalTask): Promise<boolean> {
    if (!this.deps.config.labelsWake || task.state.category === "terminal") return false;
    return LABEL_ROUTES.has(resolveRoute(task, this.deps.config, await this.agentList()).ruleKind);
  }

  /**
   * #268: the not-applicable decision for a task in an operational column
   * (Ready, or Working without a person on it), or null. It needs outbound
   * writes: the label has to land on GitHub, or the next sync would route the
   * task back to Design/UX. Human columns (Backlog, Blocked, In Review) and the
   * deploy columns are never touched.
   */
  private designNotApplicable(task: ExternalTask): DesignDecision | null {
    if (!outboundAllowed(this.deps.config)) return null;
    const column = normalizeName(task.envelope.projectColumn ?? "");
    const operational = new Set([...this.deps.config.openStatuses, ...this.deps.config.humanWorkStatuses].map(normalizeName));
    if (!column || !operational.has(column)) return null;
    if (this.humanOwner(task)) return null;
    return shouldLabelNotApplicable(task, designPolicyOf(this.deps.config));
  }

  /**
   * paperclip#454: a Portuguese flow label is a deviation. normalize.ts already
   * reads it as the English label; this writes the fix on GitHub: one POST adds
   * the English labels, one DELETE per Portuguese label. Once per label per
   * link (outbound key), so a failure retries on the next pass and a success is
   * never repeated.
   */
  private async correctPortugueseLabels(link: TaskLink, task: ExternalTask): Promise<void> {
    if (!outboundAllowed(this.deps.config)) return;
    const pending = (task.envelope.portugueseLabels ?? []).filter((l) => !link.outboundKeys.includes(`${link.id}:english-label:${normalizeName(l)}`));
    if (pending.length === 0) return;
    const english = [...new Set(pending.map((l) => englishFlowLabel(l)).filter((l): l is string => l !== null))];
    try {
      // The English label goes in before the Portuguese one leaves: the gate never drops.
      await this.deps.client.addLabels(link.repository, link.number, english);
      for (const label of pending) await this.deps.client.removeLabel(link.repository, link.number, label);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `english labels ${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      return;
    }
    for (const label of pending) link.outboundKeys.push(`${link.id}:english-label:${normalizeName(label)}`);
    this.deps.ctx.logger.info("[plugin] github portuguese flow label corrected", { externalKey: link.externalKey, removed: pending, added: english });
  }

  /**
   * #268: writes agent:design-ux:not-applicable on the GitHub issue once per
   * link, and explains it on both sides. If a person removes the label later,
   * it is not added again: that removal is the way to ask for a prototype.
   */
  private async applyDesignNotApplicable(link: TaskLink, issue: Issue, task: ExternalTask, decision: DesignDecision): Promise<ExternalTask> {
    const policy = designPolicyOf(this.deps.config);
    // paperclip#454: this key stays "design-na-v2" across the English rename, so
    // a link already labelled is never labelled or commented again (the GitHub
    // comment key below only runs past this guard).
    const key = `${link.id}:design-na-v2`;
    if (link.outboundKeys.includes(key)) return task;
    try {
      await this.deps.client.addLabels(link.repository, link.number, [policy.label]);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `design label ${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      return task;
    }
    link.outboundKeys.push(key);
    const labelled = withDesignLabel(task, policy);
    const gates = deliveryGates(labelled.labels, policy);
    const pending = gates.missing.length > 0 ? `Remaining gates: ${gates.missing.join(", ")}.` : "Every gate before the DevOps RC is satisfied.";
    const text = `Design/UX not applicable (${decision.reason}): label \`${policy.label}\` added. The design gate is satisfied and no prototype is needed. ${pending} In Review and Deploy stay human/DevOps as per the flow. If this task has a UI, remove the label and add \`agent:design-ux\`.`;
    await this.comment(issue.id, text);
    await this.safeOutbound(() => this.outbound.postComment(link, "design:not-applicable", text, issue));
    this.deps.ctx.logger.info("[plugin] github design gate not applicable", { externalKey: link.externalKey, reason: decision.reason });
    return labelled;
  }

  async importTask(task: ExternalTask, designNa: DesignDecision | null = null): Promise<ApplyOutcome> {
    const route = resolveRoute(task, this.deps.config, await this.agentList());
    if (!route.agentId) throw new GitHubError("config_invalid", `no routing target for ${task.externalKey}; configure routing.deliveryAgent`);
    const comments = await this.fetchComments(task);
    const existing = await this.findExistingIssue(task);
    const description = await this.renderBody(task, route.ruleKind, comments);
    const issue = existing ?? await this.deps.ctx.issues.create({
      companyId: this.deps.companyId,
      projectId: this.deps.config.projectId ?? undefined,
      goalId: this.deps.config.goalId ?? undefined,
      title: renderTitle(task),
      description,
      status: this.initialStatus(task, route),
      priority: toPaperclipPriority(task.priority),
      assigneeAgentId: route.agentId,
      reviewerAgentId: await this.reviewerFor(route.agentId),
      originKind: this.originKind,
      originId: this.originId(task.externalId),
      externalUrl: task.url ?? undefined,
    });
    this.issueCache.set(issue.id, issue);
    if (existing) await this.syncExternalUrl(issue, task.url);
    const now = this.nowIso();
    const link: TaskLink = {
      id: randomUUID(),
      providerKey: PROVIDER_KEY,
      connectorInstanceId: this.instanceId,
      companyId: this.deps.companyId,
      projectId: this.deps.config.projectId,
      goalId: this.deps.config.goalId,
      issueId: issue.id,
      handoffHistory: [],
      externalWorkspaceId: normalizeName(this.deps.config.owner),
      externalProjectId: task.envelope.repository,
      externalTaskId: task.externalId,
      externalKey: task.externalKey,
      externalUrl: task.url,
      repository: task.envelope.repository,
      number: task.envelope.number,
      originSide: existing ? "manual_link" : "external",
      syncMode: this.deps.config.syncMode,
      runMode: this.deps.config.runMode,
      fieldPolicy: { title: "external", description: "external", priority: "external", labels: "external", state: "shared" },
      baseSnapshot: {
        title: task.title,
        descriptionHash: this.externalHash(task),
        paperclipDescriptionHash: hash(issue.description ?? ""),
        stateName: task.state.name,
        stateCategory: task.state.category,
        paperclipStatus: issue.status,
      },
      lastExternalRevision: task.revision,
      signalFingerprint: signalFingerprint(task),
      lastPaperclipFingerprint: null,
      lastInboundAt: now,
      lastOutboundAt: null,
      lastReconcileAt: null,
      lastWakeAt: null,
      expectedExternalState: null,
      status: "pending",
      statusBeforePause: null,
      statusDetail: null,
      routing: { ruleKind: route.ruleKind, agentId: route.agentId, fingerprint: route.fingerprint },
      importedCommentIds: comments.map((c) => c.externalCommentId),
      outboundKeys: [],
      conflicts: [],
      transitions: [{ at: now, from: "pending", to: "pending", cause: existing ? "dedupe_linked_existing_issue" : "import" }],
    };
    recordSeenHumans(this.deps.config, link, task);
    await this.links.save(link);
    await this.correctPortugueseLabels(link, task);
    if (designNa) await this.applyDesignNotApplicable(link, issue, task, designNa);
    await this.applyRouteStageLabel(link, task, route);
    await this.reportRouting(link, issue, route);
    try {
      await this.outbound.postBacklink(link, issue);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `backlink ${task.externalKey}: ${errorOf(error).message}`, at: now });
    }
    transitionLink(link, "healthy", "first_sync_ok", now);
    if (this.isDeployRoute(task, route)) link.deployRouted = normalizeName(task.envelope.projectColumn ?? "");
    if (this.isDeployRoute(task, route)) this.deployPending.add(route.agentId!);
    else if (task.state.category === "active" || (this.deps.config.labelsWake && LABEL_ROUTES.has(route.ruleKind))) await this.wake(link, issue, "github_issue_imported");
    await this.links.save(link);
    await this.deps.ctx.activity.log({
      companyId: this.deps.companyId,
      message: `Imported GitHub ${task.externalKey} as ${issueLabel(issue)}`,
      entityType: "issue",
      entityId: issue.id,
      metadata: { connectorInstanceId: this.instanceId, providerKey: PROVIDER_KEY, linkId: link.id, externalTaskId: task.externalId, externalKey: task.externalKey, routedBy: route.ruleKind, idempotencyKey: this.originId(task.externalId) },
    });
    return existing ? "linked_existing" : "created";
  }

  /**
   * paperclip#448: a card admitted by the repository rule (governance and
   * internal software -> CTO) got the assignment and, at the hand-on, the
   * Working column, but no stage label: label routing could not see it and
   * column and label drifted apart (paperclip#306, #335, both [Pacote]
   * trackers). The admission now writes the owner's stage label together with
   * the assignment. A card that already has a stage label is left alone (no
   * duplicate), DevOps is never labelled here (R07 clears a stray
   * agent:devops without the gates) and human/deploy columns are not touched.
   */
  private async applyRouteStageLabel(link: TaskLink, task: ExternalTask, route: RoutingDecision): Promise<void> {
    if (route.ruleKind !== "repository" || !route.agentId || !outboundAllowed(this.deps.config)) return;
    if (task.state.category !== "active" || this.humanOwner(task)) return;
    if (stageRoles(task.labels).length > 0) return;
    const agents = await this.agentList();
    const role = agentRoles(agents).get(route.agentId);
    if (!role || role === "devops") return;
    const key = `${link.id}:route-stage-label`;
    if (link.outboundKeys.includes(key)) return;
    const label = `agent:${role}`;
    try {
      await this.deps.client.addLabels(link.repository, link.number, [label]);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `stage label ${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      return;
    }
    link.outboundKeys.push(key);
    // The label now routes the card to the same agent: record that decision,
    // so the next poll sees no new routing (no second wake, no reassignment).
    const labelled: ExternalTask = { ...task, labels: [...task.labels, label] };
    const next = resolveRoute(labelled, this.deps.config, agents);
    if (next.agentId === route.agentId) link.routing = { ruleKind: next.ruleKind, agentId: route.agentId, fingerprint: next.fingerprint };
    link.signalFingerprint = signalFingerprint(labelled);
    await this.links.save(link);
    this.deps.ctx.logger.info("[plugin] github stage label on repository admission", { companyId: this.deps.companyId, externalKey: link.externalKey, label });
  }

  private async reportRouting(link: TaskLink, issue: Issue, route: RoutingDecision): Promise<void> {
    for (const warning of route.warnings) this.health.warnings.push(`${link.externalKey}: ${warning}`);
    if (!route.unresolved) return;
    const text = `No routing rule matched GitHub ${link.externalKey}. The issue went to the triage agent.`;
    await this.comment(issue.id, text);
    await this.safeOutbound(() => this.outbound.postComment(link, "routing:unresolved", text, issue));
  }

  private async safeOutbound(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      recordError(this.health, { ...errorOf(error), at: this.nowIso() });
    }
  }

  /** True when the host actually queued a run for the wake. */
  private async wake(link: TaskLink, issue: Issue, reason: string): Promise<boolean> {
    if (this.deps.config.runMode !== "symphony_compatible" || !issue.assigneeAgentId || !WAKEABLE.has(issue.status)) return false;
    // One wake per sync pass of a link, whatever moved (label, column, comment).
    if (this.wokenInPass.has(link.id)) return false;
    const now = this.deps.now().getTime();
    if (link.lastWakeAt && now - new Date(link.lastWakeAt).getTime() < this.deps.config.wakeDebounceSeconds * 1000) return false;
    try {
      const result = await this.deps.ctx.issues.requestWakeup(issue.id, this.deps.companyId, {
        reason,
        contextSource: "github_issues.sync",
        idempotencyKey: `github:${link.id}:${reason}:${link.lastExternalRevision ?? ""}`,
      });
      link.lastWakeAt = new Date(now).toISOString();
      if (this.passLinks.has(link.id)) this.wokenInPass.add(link.id);
      if (!result.queued) {
        this.health.warnings.push(`wake ${link.externalKey} not queued by host (runId null)`);
        return false;
      }
      return true;
    } catch (error) {
      this.health.warnings.push(`wake ${link.externalKey} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async updateLinked(link: TaskLink, task: ExternalTask, force = false): Promise<ApplyOutcome> {
    // With a project configured every poll lists all open issues (a column
    // move does not change updated_at). The revision covers both updated_at
    // and the column, so an issue whose revision is the one last synced has
    // nothing new: skip it instead of refetching comments and rewriting the
    // link on every poll (#225).
    // paperclip#203 (#285, CON-1500): a label hand-off held back while a run
    // was active changes nothing on GitHub when the run ends, so the revision
    // stays equal. Such a link is not skipped: the full pass lets syncRouting
    // apply the pending hand-off instead of waiting hours for the reconcile.
    if (!force && link.status === "healthy" && task.revision !== null && link.lastExternalRevision === task.revision
      && !(await this.labelHandoffOutstanding(link, task))) return "unchanged";
    this.passLinks.add(link.id);
    try {
      return await this.updateLinkedPass(link, task);
    } finally {
      this.passLinks.delete(link.id);
      this.wokenInPass.delete(link.id);
    }
  }

  private async updateLinkedPass(link: TaskLink, task: ExternalTask): Promise<ApplyOutcome> {
    if (link.status === "paused" || link.status === "unlinked") return "skipped";
    if (!inboundAllowed(this.deps.config)) return "skipped";
    let issue = await this.issue(link.issueId);
    if (!issue) {
      this.openConflict(link, "deletion", "paperclip issue missing", null, null, null);
      await this.links.save(link);
      return "skipped";
    }
    const human = linkedHumanOwner(this.deps.config, link, task);
    if (human) {
      await releaseToHuman(this.ownership, link, issue, task, human);
      return "skipped";
    }
    const now = this.nowIso();
    const observer = this.deps.config.syncMode === "observer";
    const fresh = observer ? [] : await this.importNewComments(link, issue, task);
    issue = (await this.issue(link.issueId)) ?? issue;
    issue = await this.syncExternalUrl(issue, task.url);

    if (!observer) issue = await this.syncFields(link, issue, task);
    // #268: retroactive pass. A linked open task without UI, in an operational
    // column and never labelled by this link, gets the label before routing,
    // so a task held by design-first goes on to its next stage.
    if (!observer) await this.correctPortugueseLabels(link, task);
    if (!observer && issue.status !== "cancelled") {
      const decision = this.designNotApplicable(task);
      if (decision) task = await this.applyDesignNotApplicable(link, issue, task, decision);
    }
    if (!observer) issue = await this.syncRouting(link, issue, task);
    if (!observer) issue = await this.syncState(link, issue, task, fresh);
    if (!observer) issue = await this.syncDeploy(link, issue, task);
    if (!observer) issue = await resumeFromHuman(this.ownership, link, issue, task);
    const reopened = this.reopenedLinks.delete(link.id);
    if (!observer && !reopened) issue = await this.reactToComments(link, issue, task, fresh);

    link.baseSnapshot.stateName = task.state.name;
    link.baseSnapshot.stateCategory = task.state.category;
    recordSeenHumans(this.deps.config, link, task);
    link.lastExternalRevision = task.revision;
    link.signalFingerprint = signalFingerprint(task);
    link.lastInboundAt = now;
    link.externalKey = task.externalKey;
    link.externalUrl = task.url;
    link.repository = task.envelope.repository;
    link.number = task.envelope.number;
    if (link.status === "pending" || link.status === "error") transitionLink(link, "healthy", "sync_ok", now);
    await this.links.save(link);
    return "updated";
  }

  private async importNewComments(link: TaskLink, issue: Issue, task: ExternalTask): Promise<ExternalComment[]> {
    const comments = await this.fetchComments(task);
    const fresh: ExternalComment[] = [];
    for (const comment of comments) {
      if (link.importedCommentIds.includes(comment.externalCommentId)) continue;
      link.importedCommentIds.push(comment.externalCommentId);
      if (this.isEcho(comment)) continue;
      link.humanCommentCount = (link.humanCommentCount ?? 0) + 1;
      const command = parseCommand(comment.body);
      if (command) {
        await this.handleCommand(link, issue, task, command, comment);
        continue;
      }
      if (!this.pointer) await this.comment(issue.id, `**GitHub comment** (external, untrusted input)\n\n${renderComment(comment)}`);
      fresh.push(comment);
    }
    return fresh;
  }

  private keyOf(link: TaskLink, task: ExternalTask): string {
    return task.externalKey ?? link.externalKey ?? link.externalTaskId;
  }

  /**
   * New human comments (no echo, no bot, no command) that no state move
   * answered in this pass. On an issue done or in review they reopen it, like
   * a rejection; otherwise they wake the assignee. In pointer mode the note
   * only points at the GitHub issue; it never copies the comment.
   */
  private async reactToComments(link: TaskLink, issue: Issue, task: ExternalTask, fresh: ExternalComment[]): Promise<Issue> {
    if (fresh.length === 0) return issue;
    // agents-brain-community#571: a note on a closed issue (a production
    // report) is not a rejection. Only reopening the issue reopens the task.
    if (task.state.category === "terminal") return issue;
    if (FINISHED.has(issue.status)) {
      // paperclip#318 (#190, #225, #204): the agent posts its closing comment
      // with the shared credential just before it marks the task done. A
      // comment written at or before the task entered done/in_review is part
      // of the delivery, never a rejection.
      const since = this.finishedSince(link, issue);
      if (since !== null) fresh = fresh.filter((c) => c.createdAt === null || Date.parse(c.createdAt) > since);
      if (fresh.length === 0) return issue;
    }
    const symphony = this.deps.config.runMode === "symphony_compatible";
    if (this.deps.config.reopenOnExternalComment && symphony && FINISHED.has(issue.status)) {
      return this.reopen(link, issue, task, fresh, `New GitHub comment on ${this.keyOf(link, task)}`);
    }
    if (this.pointer) {
      const url = fresh[fresh.length - 1]!.url ?? task.url ?? link.externalUrl ?? this.keyOf(link, task);
      await this.comment(issue.id, renderNewComments(this.keyOf(link, task), url));
    }
    if (issue.status === "blocked") issue = await this.unblockOnAnswer(link, issue, fresh);
    if (this.deps.config.wakeOnExternalComment) await this.wake(link, issue, "github_external_comment");
    return issue;
  }

  /**
   * paperclip#318: when the task entered done/in_review (epoch ms), or null.
   * Paperclip's completedAt for done, and the moment the plugin saw the status
   * event (link.finishedAt); the later one wins.
   */
  private finishedSince(link: TaskLink, issue: Issue): number | null {
    const times = [issue.status === "done" ? issue.completedAt : null, link.finishedAt ?? null]
      .map((t) => (t ? new Date(t).getTime() : NaN))
      .filter((t) => Number.isFinite(t));
    return times.length > 0 ? Math.max(...times) : null;
  }

  /**
   * agents-brain-community#668 (CON-1505, CON-1246): a person answered on
   * GitHub, but the task stayed blocked and its owner was never woken (wake
   * only reaches todo/in_progress). A new comment from a person of the
   * organization on a blocked agent task returns it to todo, so the wake that
   * follows reaches the owner; if the wait is still real, the agent blocks it
   * again with the reason. At most once per comment: a comment is fresh once.
   * A person's task, a task with a live run and a comment from outside the
   * organization are left as they are.
   */
  private async unblockOnAnswer(link: TaskLink, issue: Issue, fresh: ExternalComment[]): Promise<Issue> {
    if (this.deps.config.runMode !== "symphony_compatible") return issue;
    if (!issue.assigneeAgentId || issue.assigneeUserId || this.hasActiveRun(issue)) return issue;
    if (!fresh.some((c) => ORG_ASSOCIATIONS.has(c.authorAssociation ?? ""))) return issue;
    // A relation recorded after the follow-up was created (CON-1246: added by
    // hand on 18/12) is released here too, before the move to todo.
    await this.releaseSupersededBlockers(link, issue);
    let updated: Issue;
    try {
      updated = await this.updateIssue(issue.id, { status: "todo" });
    } catch (error) {
      // e.g. 409 unresolved blockers: the task waits on another task, not on the person.
      const reason = error instanceof Error ? error.message : String(error);
      this.health.warnings.push(`unblock on answer ${link.externalKey} refused: ${reason}`);
      await this.comment(issue.id, `A person answered on GitHub ${link.externalKey}, but this task could not return to todo: ${reason}. Resolve or remove the blocking task, then continue.`);
      return issue;
    }
    link.baseSnapshot.paperclipStatus = "todo";
    await this.comment(issue.id, `A person answered on GitHub ${link.externalKey} while this task was blocked. It returns to todo: read the new comments; if the wait is still real, block it again with the reason, otherwise continue the delivery.`);
    return updated;
  }

  /**
   * agents-brain-community#668 (CON-1243 -> CON-1246): a task that a
   * follow-up replaced (it is in this link's handoff history) must not block
   * that follow-up. The server keeps a cancelled blocker unresolved until the
   * relation is removed, so the relation is removed here; blockers that are
   * not predecessors of this link are left untouched, and done predecessors
   * already resolve the follow-up. A failure is recorded and never stops the
   * sync.
   */
  private async releaseSupersededBlockers(link: TaskLink, issue: Issue): Promise<void> {
    const superseded = new Set(link.handoffHistory.map((h) => h.issueId).filter((id) => id !== issue.id));
    if (superseded.size === 0) return;
    try {
      const relations = await this.deps.ctx.issues.relations.get(issue.id, this.deps.companyId);
      const stale = relations.blockedBy.filter((b) => superseded.has(b.id) && b.status !== "done");
      if (stale.length === 0) return;
      await this.deps.ctx.issues.relations.removeBlockers(issue.id, stale.map((b) => b.id), this.deps.companyId);
      const names = stale.map((b) => issueLabel({ id: b.id, identifier: b.identifier })).join(", ");
      await this.comment(issue.id, `Removed ${names} as a blocker of this task: this follow-up replaces it (GitHub ${link.externalKey}).`);
    } catch (error) {
      this.health.warnings.push(`release superseded blockers of ${issueLabel(issue)} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async syncFields(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
    const externalHash = this.externalHash(task);
    if (externalHash === link.baseSnapshot.descriptionHash) return issue;
    const paperclipHash = hash(issue.description ?? "");
    const edited = paperclipHash !== link.baseSnapshot.paperclipDescriptionHash;
    // A pointer holds no GitHub content, so a Paperclip edit is kept without a conflict.
    if (edited && !this.pointer) {
      this.openConflict(link, "field", "description", link.baseSnapshot.descriptionHash, externalHash, paperclipHash);
      return issue;
    }
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { title: renderTitle(task), priority: toPaperclipPriority(task.priority) };
    if (!edited) patch.description = await this.renderBody(task, link.routing.ruleKind);
    const updated = await this.updateIssue(issue.id, patch);
    link.baseSnapshot.title = task.title;
    link.baseSnapshot.descriptionHash = externalHash;
    link.baseSnapshot.paperclipDescriptionHash = hash(updated.description ?? "");
    return updated;
  }

  private async syncRouting(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
    // agents-brain-community#571: labels on a closed issue are the final
    // delivery tags, not a hand-off. They never reassign, reopen or wake.
    if (task.state.category === "terminal") return issue;
    // paperclip#203 (#290): In Review, Backlog, Blocked, Deploy/Deploy HLG and
    // Done are human/DevOps columns. Routing never reassigns, comments or wakes
    // there (a card handed off by DevOps to In Review must not bounce back to
    // the repository owner). Deploy publication goes through syncDeploy and an
    // explicit owner order through `/paperclip assign` (handleCommand), both
    // outside this path. The fingerprint is left as it was, so the standing
    // routing applies again once the card returns to an operational column.
    // CON-1807 (api-platform-integration#455): documentation runs in Done
    // (owner rule 2026-12-28, agents-brain-community#685). A published card in
    // Done with a documenter stage label is handed to that agent; nothing else
    // routes in Done.
    if (this.documentationInDone(task)) {
      const route = await this.documentationRoute(task);
      if (!route || route.agentId === issue.assigneeAgentId || this.hasActiveRun(issue)) return issue;
      link.routing.fingerprint = route.fingerprint;
      return this.applyLabelRoute(link, issue, task, route);
    }
    if (this.orphanedInReview(issue, task)) return this.parkOrphanedInReview(link, issue, task);
    if (NOT_WORKING_COLUMNS.has(normalizeName(task.envelope.projectColumn ?? ""))) return issue;
    const route = resolveRoute(task, this.deps.config, await this.agentList());
    // Handled before the fingerprint check so tasks already looping when this
    // shipped (labels unchanged since the repository fallback) are parked too.
    if (route.ruleKind === "release_hold") return this.applyReleaseHold(link, issue, route);
    if (!route.agentId) return issue;
    // agents-brain-community#688 (R08): a stage-label hand-off on a Ready card
    // starts a new execution, so it takes a Working slot like an admission.
    // With the ceiling reached it waits in Ready with its label. The
    // fingerprint is not consumed, so the next pass checks the ceiling again.
    if (this.ceilingHoldsReadyHandoff(link, issue, task, route)) return issue;
    // #236: the fingerprint covers labels/column/assignee only, so it does not
    // change when a deploy or a code fix alters the decision for an issue that
    // already carried those labels when it was last synced under the old
    // decision (#224: stage label synced while the repository rule still won).
    // An equal fingerprint therefore suppresses re-routing except for that one
    // transition — repository decision giving way to a stage-label route —
    // which a code change can produce without any GitHub-side change. Every
    // other equal-fingerprint case keeps the standing decision: a comment
    // command's assignment (#92) and Paperclip-side reassignments must not be
    // walked back by the next sync. While the issue is in progress the
    // hand-off comment below fires on the fingerprint-changing event.
    const sameDecision = route.agentId === link.routing.agentId && route.ruleKind === link.routing.ruleKind;
    // agents-brain-community#510: a label hand-off held back because the task
    // was in progress stays pending (link.routing.agentId still names the old
    // decision) and is applied on the first sync that finds no active run,
    // even though the fingerprint no longer changes.
    if (route.fingerprint === link.routing.fingerprint && this.pendingLabelHandoff(link, issue, route) && !this.hasActiveRun(issue)) {
      return this.applyLabelRoute(link, issue, task, route);
    }
    // paperclip#348 rule: gates complete in an operational column route to
    // DevOps on every pass until the state changes. No stored decision or
    // fingerprint may consume it: a task left with another agent (in_review,
    // todo, an in_progress with no run) after the decision was recorded as
    // DevOps never reached DevOps before.
    if (this.gatesStray(issue, route)) return this.applyLabelRoute(link, issue, task, route);
    if (this.finishedStranded(link, issue, task, route)) return this.reopenStranded(link, issue, task, route);
    if (this.blockedInOpenColumn(link, issue, task, route)) return this.reactivateBlocked(link, issue, task, route);
    // agents-brain-community#686: an ownerless task on a Working card with a
    // stage label is handed to that label's agent on every pass.
    if (this.orphanedLabelRoute(issue, task, route)) return this.applyLabelRoute(link, issue, task, route);
    // CON-1500: the label's agent already holds the task (handed off in
    // Paperclip). Record the decision as applied so the link is skipped as
    // unchanged again instead of a full pass on every poll.
    if (route.fingerprint === link.routing.fingerprint && LABEL_ROUTES.has(route.ruleKind)
      && issue.assigneeAgentId === route.agentId && link.routing.agentId !== route.agentId
      && link.routing.ruleKind !== "comment_command") {
      link.routing = { ruleKind: route.ruleKind, agentId: route.agentId, fingerprint: link.routing.fingerprint };
      return issue;
    }
    const stageOverRepository = route.ruleKind === "agent_label" && link.routing.ruleKind === "repository";
    if (route.fingerprint === link.routing.fingerprint && (sameDecision || !stageOverRepository || issue.status === "in_progress")) return issue;
    link.routing.fingerprint = route.fingerprint;
    for (const warning of route.warnings) this.health.warnings.push(`${link.externalKey}: ${warning}`);
    // #131: a label added, removed, or switched routes like a column move.
    const labelDriven = this.deps.config.labelsWake && (LABEL_ROUTES.has(route.ruleKind) || LABEL_ROUTES.has(link.routing.ruleKind));
    if (!labelDriven && (route.ruleKind === "default_route" || route.ruleKind === "triage_fallback")) return issue;
    // #92: the same decision as before is not a new routing. A change that
    // leaves the rule's agent as it was (another label, an assignee, a field)
    // keeps whoever Paperclip assigned since (verdict, escalation, hand-off).
    if (sameDecision) return issue;
    if (labelDriven) return this.applyLabelRoute(link, issue, task, route);
    return this.applyAssignment(link, issue, route);
  }

  /**
   * #131: a label route assigns the task to the label's agent, activates it
   * (backlog/blocked to todo, a finished round reopened) and wakes the agent.
   * A route that replaces a removed label only reassigns, and wakes the new
   * agent when the task is already open. A task in progress keeps its agent.
   */
  private async applyLabelRoute(link: TaskLink, issue: Issue, task: ExternalTask, route: RoutingDecision): Promise<Issue> {
    const agentId = route.agentId!;
    const symphony = this.deps.config.runMode === "symphony_compatible";
    const activate = symphony && LABEL_ROUTES.has(route.ruleKind);
    const target = (await this.agentList()).find((a) => a.id === agentId);
    const name = target?.name ?? agentId;
    // agents-brain-community#510: only a running agent keeps its task. With no
    // active run the old owner is merely re-woken by continuation and, by
    // governance, never touches the assignee, so the plugin hands off itself
    // (to todo, below). With a run active the hand-off stays pending until the
    // run ends (see syncRouting).
    const agentOwned = Boolean(issue.assigneeAgentId) && !issue.assigneeUserId;
    const handOffInProgress = issue.status === "in_progress" && issue.assigneeAgentId !== agentId && agentOwned;
    if (issue.status === "in_progress" && issue.assigneeAgentId !== agentId && route.ruleKind !== "delivery_gates") {
      if (!agentOwned) {
        await this.comment(issue.id, `GitHub routing (${route.ruleKind}) now points to ${name}. The current owner should hand off this issue.`);
        return issue;
      }
      if (this.hasActiveRun(issue)) {
        await this.comment(issue.id, `GitHub routing (${route.ruleKind}) now points to ${name}. The hand-off happens automatically when the current run ends.`);
        return issue;
      }
    }
    // #276: delivery_gates means every validator already accepted, so the
    // previous owner is done even if the task still says in_progress (the
    // Security-owned api-platform-mcp#166 never reached DevOps). Reassign,
    // activate and wake DevOps, and say why: Working + gates complete is
    // the homologation trigger, not a reason to wait for Deploy.
    link.routing = { ruleKind: route.ruleKind, agentId, fingerprint: link.routing.fingerprint };
    let updated = issue;
    if (issue.assigneeAgentId !== agentId) {
      updated = await this.updateIssue(issue.id, { assigneeAgentId: agentId, reviewerAgentId: await this.reviewerFor(agentId) });
      await this.comment(issue.id, route.ruleKind === "delivery_gates"
        ? `GitHub ${link.externalKey}: every delivery gate is accepted, so this routes to ${name} for homologation now. Working/Ready + gates complete is the trigger: compose one frozen RC with the eligible tasks, promote staging until it equals the RC tip, validate, move the inventoried tasks to In Review in GitHub, and only then remove agent:devops. Deploy is production after human homologation; never block this for being in Working.`
        : `GitHub ${link.externalKey} labels (${route.ruleKind}) route this issue to ${name}.`);
    }
    // #510: the previous owner's in_progress is not the new owner's; the new
    // agent starts from todo like any routed task.
    if (handOffInProgress && !this.hasActiveRun(issue)) {
      updated = await this.updateIssue(updated.id, { status: "todo" });
      link.baseSnapshot.paperclipStatus = "todo";
    }
    // paperclip#348 (CON-1558): the last stage label was removed (Design/UX
    // accepted a task with no screen, say) and the default route takes over.
    // A finished round on a card still in an open column (Working, Ready)
    // would hold a Working slot with nobody to run it: waking a done task
    // queues nothing. The open column is the trigger, so the task goes back
    // to todo for the default agent. Not a rejection, so no reopen notice.
    if (!activate && symphony && FALLBACK_ROUTES.has(route.ruleKind) && FINISHED.has(updated.status)
      && task.state.category === "active") {
      await this.comment(updated.id, `GitHub ${link.externalKey} has no stage label left and is still in "${task.envelope.projectColumn}", so the task returns to todo for ${name}. Continue the delivery and hand off with the next stage label (agent:qa, for example).`);
      updated = await this.updateIssue(updated.id, { status: "todo" });
      link.baseSnapshot.paperclipStatus = "todo";
    }
    if (!activate) {
      await this.wake(link, updated, "github_label_routed");
      return updated;
    }
    if (FINISHED.has(updated.status)) {
      return this.reopen(link, updated, task, [], `GitHub ${link.externalKey} labels route it to ${name}`);
    }
    if (LABEL_ACTIVATES.has(updated.status)) {
      updated = await this.updateIssue(updated.id, { status: "todo" });
      link.baseSnapshot.paperclipStatus = "todo";
    }
    await this.wake(link, updated, "github_label_routed");
    return updated;
  }

  /** CON-1807: open, in Done, published to production, with a documentation-role stage label. */
  private documentationInDone(task: ExternalTask): boolean {
    if (task.state.category === "terminal") return false;
    if (normalizeName(task.envelope.projectColumn ?? "") !== "done") return false;
    const labels = task.labels.map((l) => normalizeName(l));
    return labels.includes(PRODUCTION_LABEL) && stageRoles(labels).some((role) => isDocumentationRole(role));
  }

  /** The stage-label route to a documentation agent (documenter/Manager), or null (CON-1807). */
  private async documentationRoute(task: ExternalTask): Promise<RoutingDecision | null> {
    const agents = await this.agentList();
    const route = resolveRoute(task, this.deps.config, agents);
    const target = agents.find((a) => a.id === route.agentId);
    if (!target || !LABEL_ROUTES.has(route.ruleKind)) return null;
    const names = [target.urlKey, target.name, target.role].filter(Boolean).map((n) => String(n).replace(/\s+/g, "-"));
    // paperclip#162 (agents-brain-community#407): agent:manager is a batch
    // mark for the Manager's weekly routine, never a hand-off: no wake.
    if (names.some((n) => normalizeName(n) === "manager")) return null;
    const documentation = names.some((n) => isDocumentationRole(n));
    return documentation ? route : null;
  }

  /**
   * paperclip#203 (CON-1500): the label route points at another agent than the
   * standing decision, in an operational column, and that decision is not an
   * owner's comment command. Read from GitHub data only (no Paperclip call),
   * so it is cheap to check for every unchanged link on each poll.
   */
  private async labelHandoffOutstanding(link: TaskLink, task: ExternalTask): Promise<boolean> {
    if (!this.deps.config.labelsWake || task.state.category === "terminal") return false;
    if (link.routing.ruleKind === "comment_command") return false;
    // CON-1807: a documenter label on a published card in Done is a hand-off.
    if (this.documentationInDone(task)) {
      const route = await this.documentationRoute(task);
      return Boolean(route && route.agentId !== link.routing.agentId);
    }
    // #732: a task released with no owner on an In Review card (one read, only
    // for links whose last synced Paperclip status is todo).
    if (link.issueId && link.baseSnapshot.paperclipStatus === "todo"
      && normalizeName(task.envelope.projectColumn ?? "") === "in review") {
      const issue = await this.issue(link.issueId, true);
      return Boolean(issue && this.orphanedInReview(issue, task));
    }
    if (NOT_WORKING_COLUMNS.has(normalizeName(task.envelope.projectColumn ?? ""))) return false;
    const route = resolveRoute(task, this.deps.config, await this.agentList());
    if (LABEL_ROUTES.has(route.ruleKind) && Boolean(route.agentId) && route.agentId !== link.routing.agentId) return true;
    // paperclip#348 class (a): a blocked agent task on a Ready/Working card. Read
    // only for links whose last synced Paperclip status is blocked.
    if (link.issueId && route.agentId && link.baseSnapshot.paperclipStatus === "blocked"
      && OPEN_QUEUE_COLUMNS.has(normalizeName(task.envelope.projectColumn ?? ""))) {
      const issue = await this.issue(link.issueId, true);
      if (issue && this.blockedInOpenColumn(link, issue, task, route)) return true;
    }
    // paperclip#348: the hand-off is a function of the state, not of a label
    // event. Gates complete with the task elsewhere is outstanding on every
    // poll (one Paperclip read, only for gates-complete cards).
    // paperclip#348 (CON-1558): a finished round left in Working on the
    // default route holds a slot with nobody to run it (one read, only for
    // default-route cards in Working).
    if (FALLBACK_ROUTES.has(route.ruleKind) && link.issueId && normalizeName(task.envelope.projectColumn ?? "") === "working") {
      const issue = await this.issue(link.issueId, true);
      if (!issue) return false;
      if (this.finishedStranded(link, issue, task, route)) return true;
      // #695: a reopened (state-route) card is also checked for an ownerless task.
      // #732: so is a repository-route card (governance rejection to the owner).
      return ORPHAN_ROUTES.has(route.ruleKind) && this.orphanedLabelRoute(issue, task, route);
    }
    // agents-brain-community#686: a stage-label card in Working whose task lost
    // its owner (one read, only for label-route cards in Working). #695: the
    // reopened state rule wins over the stage label and counts the same.
    if (ORPHAN_ROUTES.has(route.ruleKind) && route.agentId && link.issueId
      && normalizeName(task.envelope.projectColumn ?? "") === "working") {
      const issue = await this.issue(link.issueId, true);
      if (issue && this.orphanedLabelRoute(issue, task, route)) return true;
    }
    if (route.ruleKind !== "delivery_gates" || !link.issueId) return false;
    const issue = await this.issue(link.issueId, true);
    return Boolean(issue && this.gatesStray(issue, route));
  }

  /**
   * agents-brain-community#686 (ui-ppc#170 / CON-1748): the Developer released
   * the checkout before swapping labels. The release left the task with no
   * owner and cancelled the run (issue_reassigned) before the swap, so the card
   * held a Working slot with a stage label and nobody to run it. The label
   * fingerprint never changed, so nothing re-routed it. An open (todo/backlog)
   * task with no assignee on a Working card goes to the label's agent.
   * agents-brain-community#695 (app-community#1460 / CON-1283): a reopened
   * issue routes by the `reopened` state rule ahead of its stage label, so
   * the QA-rejection follow-up (created todo, then released with no owner)
   * was never handed back. The reopened fixer counts as the route here too.
   */
  private orphanedLabelRoute(issue: Issue, task: ExternalTask, route: RoutingDecision): boolean {
    if (!ORPHAN_ROUTES.has(route.ruleKind) || !route.agentId || task.state.category === "terminal") return false;
    if (normalizeName(task.envelope.projectColumn ?? "") !== "working") return false;
    if (issue.assigneeAgentId || issue.assigneeUserId || this.hasActiveRun(issue)) return false;
    // #695 (ui-ppc#144 / CON-1610): the reopened rule only holds until the
    // Developer delivers again. Delivered (developer:done or qa:accepted) with
    // a stage label other than agent:developer is the next stage's work, as
    // the board machine says, so the reopened fixer does not take it back.
    if (route.ruleKind === "state" && this.reopenedRoundDelivered(task)) return false;
    return issue.status === "todo" || issue.status === "backlog";
  }

  /**
   * agents-brain-community#732 (api-platform-integration#604 / CON-1894): DevOps
   * moved the card to In Review and released the checkout, which left the task
   * todo with no owner. In Review is homologation (R10): nobody runs it, so the
   * task waits there as in_review instead of reading as a lost hand-off. Only
   * the status changes; no one is assigned or woken.
   */
  private orphanedInReview(issue: Issue, task: ExternalTask): boolean {
    if (task.state.category === "terminal") return false;
    if (normalizeName(task.envelope.projectColumn ?? "") !== "in review") return false;
    if (issue.assigneeAgentId || issue.assigneeUserId || this.hasActiveRun(issue)) return false;
    return issue.status === "todo";
  }

  private async parkOrphanedInReview(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
    const updated = await this.updateIssue(issue.id, { status: "in_review" });
    link.baseSnapshot.paperclipStatus = "in_review";
    await this.comment(issue.id, `GitHub ${link.externalKey} is in "${task.envelope.projectColumn}" and the task was released with no owner, so it waits as in_review for the human homologation. No agent is assigned or woken.`);
    return updated;
  }

  /** A reopened issue whose new round the Developer already delivered (#695). */
  private reopenedRoundDelivered(task: ExternalTask): boolean {
    const labels = task.labels.map((l) => normalizeName(l));
    if (labels.includes("agent:developer") || !developerDelivered(labels)) return false;
    return stageRoles(labels).some((role) => role !== "developer");
  }

  /**
   * agents-brain-community#688 (R08): api-platform-integration#486 was handed
   * from Developer to QA while its card sat in Ready; the QA run started and
   * the hand-on took it to Working as the 6th card. A label hand-off on a
   * Ready card is held while the rest of the board (this card's own slot left
   * out, plus the cards admitted since the read) already fills maxWorking.
   * Working cards keep their slot, so they are never held; DevOps (gates
   * complete, R07) and roles outside the ceiling are never held either.
   * Without a fresh board read the legacy behaviour stays.
   */
  private ceilingHoldsReadyHandoff(link: TaskLink, issue: Issue, task: ExternalTask, route: RoutingDecision): boolean {
    const maxWorking = this.deps.config.admission.maxWorking;
    if (!maxWorking || !route.agentId || !LABEL_ROUTES.has(route.ruleKind) || route.ruleKind === "delivery_gates") return false;
    if (normalizeName(task.envelope.projectColumn ?? "") !== "ready") return false;
    if (issue.assigneeAgentId === route.agentId || issue.assigneeUserId) return false;
    const board = this.freshBoard();
    if (!board) return false;
    const role = board.roles.get(route.agentId) ?? null;
    const key = normalizeName(`${link.repository}#${link.number}`);
    // paperclip#451: a lane role (Manager, CTO) waits while the lane executes.
    if (role && laneHeldRole(role, board.config) && laneExecuting(board.state, board.config, key)) {
      this.defer("exclusive_agent_busy", link.externalKey ?? key);
      this.deps.ctx.logger.info("github label hand-off held by the priority lane", { companyId: this.deps.companyId, externalKey: link.externalKey, toAgent: route.agentId, lane: board.config.priorityLane, ruleId: "R08-ceiling-counts-whole-working-column" });
      return true;
    }
    if (!role || role === "devops" || outsideCeiling(role, board.config)) return false;
    const others = board.state.items.filter((item) => normalizeName(`${item.repository}#${item.number}`) !== key);
    const occupiedByOthers = occupancy({ ...board.state, items: others }, board.config) + board.admitted;
    if (occupiedByOthers < maxWorking) {
      // The hand-off goes ahead: a card that held no slot now takes one until
      // the next read sees it, so the other Ready hand-offs of this pass count it.
      const own = occupancy(board.state, board.config) - occupancy({ ...board.state, items: others }, board.config);
      if (own <= 0 && this.board) this.board.admitted += 1;
      return false;
    }
    this.defer("working_limit", link.externalKey ?? key);
    this.deps.ctx.logger.info("github label hand-off held by working limit", {
      companyId: this.deps.companyId,
      externalKey: link.externalKey,
      issue: issue.identifier ?? issue.id,
      toAgent: route.agentId,
      occupied: occupiedByOthers,
      maxWorking,
      ruleId: "R08-ceiling-counts-whole-working-column",
    });
    return true;
  }

  /**
   * paperclip#348: every delivery gate is accepted (route delivery_gates), but
   * the task is still with another agent and nothing runs it. A person's task,
   * a blocked/finished task and a task with a live run are left alone.
   */
  private gatesStray(issue: Issue, route: RoutingDecision): boolean {
    return route.ruleKind === "delivery_gates" && Boolean(route.agentId)
      && issue.assigneeAgentId !== route.agentId && !issue.assigneeUserId
      && GATES_STRAY_STATUSES.has(issue.status) && !this.hasActiveRun(issue);
  }

  /**
   * paperclip#348 (CON-1558): the card is in Working, no stage label routes it
   * (default route), and the task is done with nothing running it, so it holds
   * a Working slot forever. Returned to todo once per task: a second finished
   * round with no hand-off is left for supervision instead of looping.
   */
  private finishedStranded(link: TaskLink, issue: Issue, task: ExternalTask, route: RoutingDecision): boolean {
    return this.deps.config.runMode === "symphony_compatible"
      && FALLBACK_ROUTES.has(route.ruleKind) && Boolean(route.agentId)
      && normalizeName(task.envelope.projectColumn ?? "") === "working" && task.state.category !== "terminal"
      && issue.status === "done" && !issue.assigneeUserId && !this.hasActiveRun(issue)
      && link.strandedReopened !== issue.id;
  }

  /**
   * paperclip#348 class (a) (CON-1480, 1331, 1320, 1458, 1534, 1108, 1104,
   * 1376, 1115): the card is in Ready or Working, the task is blocked with an
   * agent and nothing runs it. No rule reactivated it: LABEL_ACTIVATES only
   * acts when the route changes, and with the same label and owner the task
   * stayed blocked forever. The open column is the trigger: the task returns to
   * todo for the route's agent with a wake. If the wait is real, the agent
   * blocks again and the card follows to Blocked (#591). Only a block seen on
   * the open card for BLOCKED_MIN_AGE_MS, once per link per
   * BLOCKED_REACTIVATION_SPACING_MS; a person's task is never touched.
   */
  private blockedInOpenColumn(link: TaskLink, issue: Issue, task: ExternalTask, route: RoutingDecision): boolean {
    if (this.deps.config.runMode !== "symphony_compatible" || !route.agentId) return false;
    if (!OPEN_QUEUE_COLUMNS.has(normalizeName(task.envelope.projectColumn ?? "")) || task.state.category === "terminal") return false;
    const key = `${this.deps.companyId}:${link.id}`;
    if (issue.status !== "blocked" || !issue.assigneeAgentId || issue.assigneeUserId || this.hasActiveRun(issue)) {
      blockedSightings.delete(key);
      return false;
    }
    const now = this.deps.now().getTime();
    const seen = blockedSightings.get(key);
    if (seen === undefined) {
      blockedSightings.set(key, now);
      return false;
    }
    if (now - seen < BLOCKED_MIN_AGE_MS) return false;
    const last = link.blockedReactivatedAt ? Date.parse(link.blockedReactivatedAt) : Number.NaN;
    return !Number.isFinite(last) || now - last >= BLOCKED_REACTIVATION_SPACING_MS;
  }

  private async reactivateBlocked(link: TaskLink, issue: Issue, task: ExternalTask, route: RoutingDecision): Promise<Issue> {
    const agentId = route.agentId!;
    const name = (await this.agentList()).find((a) => a.id === agentId)?.name ?? agentId;
    link.blockedReactivatedAt = this.nowIso();
    blockedSightings.delete(`${this.deps.companyId}:${link.id}`);
    link.routing = { ...link.routing, ruleKind: route.ruleKind, agentId };
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { status: "todo" };
    if (issue.assigneeAgentId !== agentId) {
      patch.assigneeAgentId = agentId;
      patch.reviewerAgentId = await this.reviewerFor(agentId);
    }
    let updated: Issue;
    try {
      updated = await this.updateIssue(issue.id, patch);
    } catch (error) {
      this.health.warnings.push(`reactivate blocked ${link.externalKey} refused: ${error instanceof Error ? error.message : String(error)}`);
      return issue;
    }
    link.baseSnapshot.paperclipStatus = "todo";
    await this.comment(issue.id, `GitHub ${link.externalKey} is in "${task.envelope.projectColumn}" (an operational column) but this task was blocked with nobody running it. It returns to todo for ${name}. If the wait is still real, block it again and the card goes to Blocked; otherwise continue the delivery.`);
    await this.wake(link, updated, "github_column_reactivated");
    return updated;
  }

  private async reopenStranded(link: TaskLink, issue: Issue, task: ExternalTask, route: RoutingDecision): Promise<Issue> {
    const agentId = route.agentId!;
    const name = (await this.agentList()).find((a) => a.id === agentId)?.name ?? agentId;
    link.strandedReopened = issue.id;
    link.routing = { ...link.routing, ruleKind: route.ruleKind, agentId };
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { status: "todo" };
    if (issue.assigneeAgentId !== agentId) {
      patch.assigneeAgentId = agentId;
      patch.reviewerAgentId = await this.reviewerFor(agentId);
    }
    await this.comment(issue.id, `GitHub ${link.externalKey} is still in "${task.envelope.projectColumn}" with no stage label and this task is done, so it held a Working slot with nobody to run it. It returns to todo for ${name}: continue the delivery and hand off with the next stage label (agent:qa, for example), or close the GitHub issue when the work is already in production.`);
    const updated = await this.updateIssue(issue.id, patch);
    link.baseSnapshot.paperclipStatus = "todo";
    await this.wake(link, updated, "github_label_routed");
    return updated;
  }

  private hasActiveRun(issue: Issue): boolean {
    return Boolean(issue.executionRunId || issue.checkoutRunId);
  }

  /**
   * #510: a label route that was not applied because the task was in progress
   * with another agent. Only an agent-owned task qualifies (a person's task is
   * never taken), and a Paperclip-side reassignment after the route was applied
   * is not pending (link.routing.agentId already equals the route, #92).
   *
   * paperclip#203 (#285): the old owner's run can end with the task back in
   * todo (parked on a monitor, released) before the next sync. The fingerprint
   * was already consumed by the held-back event, so without this the label's
   * agent never gets the task. A todo task is pending only while its assignee
   * label decision is still the standing one (a held hand-off leaves it
   * untouched).
   *
   * CON-1500: the assignee may differ from the old routed owner (QA routed,
   * Security assigned by the QA verdict, label now DevOps). The label decision
   * is still pending, so the task goes to the label's agent. Kept as they are:
   * a person's task, an owner's comment command (#92, routing records
   * comment_command), and a reassignment that already matches the route.
   */
  private pendingLabelHandoff(link: TaskLink, issue: Issue, route: RoutingDecision): boolean {
    const heldStatus = issue.status === "in_progress"
      || (issue.status === "todo" && LABEL_ROUTES.has(link.routing.ruleKind));
    return this.deps.config.labelsWake
      && link.routing.ruleKind !== "comment_command"
      && LABEL_ROUTES.has(route.ruleKind)
      && heldStatus
      && Boolean(issue.assigneeAgentId)
      && !issue.assigneeUserId
      && issue.assigneeAgentId !== route.agentId
      && link.routing.agentId !== route.agentId;
  }

  /**
   * agents-brain-community#538: an issue waiting in a frozen RC has no work
   * for any agent. Park the task once (backlog, owned by DevOps when it is not
   * checked out) and wake nobody, so no owner loops on continuation wakes. A
   * new stage label later re-activates it through applyLabelRoute.
   */
  private async applyReleaseHold(link: TaskLink, issue: Issue, route: RoutingDecision): Promise<Issue> {
    if (link.routing.ruleKind === "release_hold") return issue;
    for (const warning of route.warnings) this.health.warnings.push(`${link.externalKey}: ${warning}`);
    link.routing = { ruleKind: "release_hold", agentId: route.agentId ?? link.routing.agentId, fingerprint: route.fingerprint };
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = {};
    if (RELEASE_HOLD_PARKS.has(issue.status)) patch.status = "backlog";
    const checkedOut = Boolean(issue.checkoutRunId || issue.executionRunId);
    if (route.agentId && issue.assigneeAgentId !== route.agentId && !checkedOut) {
      patch.assigneeAgentId = route.agentId;
      patch.reviewerAgentId = await this.reviewerFor(route.agentId);
    }
    if (Object.keys(patch).length === 0) return issue;
    const updated = await this.updateIssue(issue.id, patch);
    if (patch.status) link.baseSnapshot.paperclipStatus = "backlog";
    await this.comment(issue.id, `GitHub ${link.externalKey} is in a frozen RC (rc/* label, every delivery gate accepted, no stage label): this is homologation, not new work, so no agent is woken and the task waits in backlog. It resumes when a stage label (agent:<role>) is applied, a gate is reopened or the issue is closed after production.`);
    return updated;
  }

  private async applyAssignment(link: TaskLink, issue: Issue, route: RoutingDecision): Promise<Issue> {
    if (!route.agentId || issue.assigneeAgentId === route.agentId) {
      link.routing = { ...link.routing, ruleKind: route.ruleKind, agentId: route.agentId ?? link.routing.agentId };
      return issue;
    }
    const target = (await this.agentList()).find((a) => a.id === route.agentId);
    if (issue.status === "in_progress") {
      await this.comment(issue.id, `GitHub routing (${route.ruleKind}) now points to ${target?.name ?? route.agentId}. The current owner should hand off this issue.`);
      return issue;
    }
    link.routing = { ruleKind: route.ruleKind, agentId: route.agentId, fingerprint: link.routing.fingerprint };
    return this.updateIssue(issue.id, { assigneeAgentId: route.agentId });
  }

  /** Deploy cards routed to the agent that are still to be published (open, todo or in progress). */
  private async deployBatchOf(agentId: string): Promise<Array<{ issue: Issue; link: TaskLink }>> {
    const members: Array<{ issue: Issue; link: TaskLink }> = [];
    for (const issue of await this.liveOpen(agentId, 100)) {
      const link = await this.links.getByIssue(issue.id);
      if (link && link.routing.agentId === agentId && this.linkInDeploy(link)) members.push({ issue, link });
    }
    return members.sort((a, b) => String(a.issue.createdAt).localeCompare(String(b.issue.createdAt)) || String(a.issue.identifier ?? a.issue.id).localeCompare(String(b.issue.identifier ?? b.issue.id)));
  }

  /**
   * #595: the owner wants ONE publication of everything in Deploy / Deploy HLG.
   * The agent is woken once per batch, on the oldest card, and the wake reason
   * and a comment on that card list every card of the batch. No wake while the
   * agent runs or a Deploy wake is still queued/running, nor while the set of
   * cards is the one already woken (health.deployBatches, per agent).
   */
  private async wakeDeployBatch(agent: RoutableAgent): Promise<"queued" | "skipped"> {
    if (this.deps.config.runMode !== "symphony_compatible" || this.agentDown(agent)) return "skipped";
    const members = await this.deployBatchOf(agent.id);
    const fingerprint = JSON.stringify(members.map((m) => m.issue.id).sort());
    const batches = (this.health.deployBatches ??= {});
    const prior = batches[agent.id];
    if (members.length === 0) {
      if (prior && prior.fingerprint !== fingerprint) batches[agent.id] = { ...prior, fingerprint, issueIds: [] };
      return "skipped";
    }
    if (prior?.fingerprint === fingerprint) return "skipped";
    if (agent.status === "running") return "skipped";
    if (members.some((m) => m.issue.status === "in_progress" && (m.issue.executionRunId || m.issue.checkoutRunId))) return "skipped";
    const now = this.deps.now().getTime();
    if (prior?.leadIssueId && now - new Date(prior.wokenAt).getTime() < DEPLOY_WAKE_GRACE_MS && members.some((m) => m.issue.id === prior.leadIssueId && m.issue.status === "todo")) return "skipped";
    const lead = members[0]!;
    const labelOf = (m: { issue: Issue; link: TaskLink }) => `${issueLabel(m.issue)} (${m.link.externalKey ?? `${m.link.repository}#${m.link.number}`})`;
    const list = members.map(labelOf);
    const queued = await this.wake(lead.link, lead.issue, `github_deploy_column:${list.join(", ")}`);
    await this.links.save(lead.link);
    if (!queued) return "skipped";
    batches[agent.id] = { fingerprint, leadIssueId: lead.issue.id, issueIds: members.map((m) => m.issue.id), wokenAt: new Date(now).toISOString() };
    this.deps.ctx.logger.info("github deploy batch wake", { companyId: this.deps.companyId, agent: agent.name, lead: lead.issue.identifier ?? lead.issue.id, cards: list.length });
    await this.comment(lead.issue.id, `Deploy batch: publish ONE version with all ${list.length} card(s) in Deploy / Deploy HLG routed to ${agent.name} (this issue leads the batch; the others are not woken separately):\n${list.map((l) => `- ${l}`).join("\n")}`);
    return "queued";
  }

  private async flushDeployBatches(): Promise<void> {
    if (this.deployPending.size === 0) return;
    const ids = [...this.deployPending];
    this.deployPending.clear();
    const agents = await this.agentList();
    for (const id of ids) {
      const agent = agents.find((a) => a.id === id);
      if (agent) await this.wakeDeployBatch(agent);
    }
  }

  /**
   * agents-brain-community#595 (temporary): a card in Deploy / Deploy HLG is the
   * owner's order to publish now. Once per stay in the column (link.deployRouted,
   * cleared when the card leaves it, so DevOps finishing the task while the card
   * is still there does not loop), the issue goes to the rule's agent and is
   * reopened to todo whatever it was (done, cancelled, in review, backlog,
   * blocked, assigned elsewhere), and the agent is woken unless it is running
   * (dispatch wakes it when it is idle). An issue in progress with a live run
   * under another agent is left alone and tried again once the run ends.
   */
  private async syncDeploy(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
    const column = normalizeName(task.envelope.projectColumn ?? "");
    const agents = await this.agentList();
    const route = resolveRoute(task, this.deps.config, agents);
    if (!this.isDeployRoute(task, route)) {
      if (link.deployRouted && !DEPLOY_COLUMNS.has(column)) link.deployRouted = null;
      return issue;
    }
    if (link.deployRouted === column) return issue;
    if (this.deps.config.runMode !== "symphony_compatible") return issue;
    const agentId = route.agentId!;
    if (issue.status === "in_progress" && (issue.executionRunId || issue.checkoutRunId) && issue.assigneeAgentId !== agentId) return issue;
    const target = agents.find((a) => a.id === agentId);
    const name = target?.name ?? agentId;
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = {};
    if (issue.assigneeAgentId !== agentId) {
      patch.assigneeAgentId = agentId;
      patch.reviewerAgentId = await this.reviewerFor(agentId);
    }
    const wasStatus = issue.status;
    if (wasStatus !== "todo" && wasStatus !== "in_progress") patch.status = "todo";
    link.routing = { ruleKind: route.ruleKind, agentId, fingerprint: route.fingerprint };
    link.deployRouted = column;
    let updated = issue;
    if (Object.keys(patch).length > 0) {
      await this.comment(issue.id, `GitHub ${this.keyOf(link, task)} is in "${task.envelope.projectColumn}": the owner ordered publication now, so this issue goes to ${name}${patch.status ? ` and is reopened (was ${wasStatus})` : ""}.`);
      updated = await this.updateIssue(issue.id, patch);
      if (patch.status) link.baseSnapshot.paperclipStatus = "todo";
    }
    // One wake for the whole batch, after the pass (flushDeployBatches).
    this.deployPending.add(agentId);
    return updated;
  }

  /**
   * Reacts to a move between external states. Only the panel's status lists
   * act: an open status activates the task (assigned to the delivery agent
   * when it still holds a default route, todo, woken) or reopens a finished
   * one; a reopen status reopens a task that is done or in review; a closed
   * issue may close or conflict. Any other state is idle. A change of the
   * lists alone is not a move, so saving the settings never reopens tasks.
   */
  private async syncState(link: TaskLink, issue: Issue, task: ExternalTask, fresh: ExternalComment[]): Promise<Issue> {
    const prev = link.baseSnapshot;
    const next = task.state;
    // agents-brain-community#571: a closed issue that is finished settles the
    // task on every pass, so links already in a closure conflict heal on the
    // next reconcile instead of waking the assignee for nothing.
    const settled = await this.settleClosedIssue(link, issue, task);
    if (settled) return settled;
    if (normalizeName(prev.stateName) === normalizeName(next.name)) return issue;
    if (link.expectedExternalState && normalizeName(link.expectedExternalState) === normalizeName(next.name)) {
      link.expectedExternalState = null;
      return issue;
    }
    link.expectedExternalState = null;
    const symphony = this.deps.config.runMode === "symphony_compatible";
    const move = `GitHub ${link.externalKey} moved from "${prev.stateName}" to "${next.name}"`;

    if (next.category === "active" || next.category === "reopen") {
      const reopenable = next.category === "active" ? REOPENABLE : FINISHED;
      if (reopenable.has(issue.status)) {
        if (!symphony) {
          await this.comment(issue.id, `${move}. The run mode is ${this.deps.config.runMode}, so the issue was not reopened.`);
          return issue;
        }
        return this.reopen(link, issue, task, fresh, move);
      }
      if (next.category === "reopen") return issue;
      if (issue.status === "backlog" && symphony) {
        const updated = await this.updateIssue(issue.id, await this.activationPatch(link, issue));
        await this.wake(link, updated, "github_issue_active");
        return updated;
      }
      await this.wake(link, issue, "github_issue_active");
      return issue;
    }

    if (next.category === "terminal") {
      if (await this.reopenClosedByMerge(link, issue, task, prev.stateName)) return issue;
      if (CLOSED.has(issue.status)) return issue;
      if (this.deps.config.allowAutoClose && (issue.status === "backlog" || issue.status === "todo")) {
        await this.comment(issue.id, `${move}. Auto-close is on and no work started, so the issue was closed.`);
        return this.updateIssue(issue.id, { status: task.envelope.stateReason === "not_planned" ? "cancelled" : "done" });
      }
      this.openConflict(link, "closure", "state", prev.stateName, next.name, issue.status);
      await this.comment(issue.id, `${move} (a terminal state) while this issue is ${issue.status}. The link is in conflict until an operator or the assignee resolves it.`);
      return issue;
    }
    return issue;
  }

  /**
   * agents-brain-community#571: closes the task of a GitHub issue that is
   * closed and finished: closed as not planned (cancelled), or closed as
   * completed with the production delivery tag (done). A task with a live run
   * waits for the run to end; the next pass settles it. Reopening the GitHub
   * issue reopens the task, so the close is reversible. Returns null when the
   * issue is open, the task is already closed, or the close is not finished
   * (that stays a closure conflict for an operator). A Blocked task follows
   * the same gate (paperclip#285): closed as completed without the production
   * tag keeps the closure conflict, so a merged `Closes #N` never skips the
   * QA/Security/DevOps gates. The governance repository publishes directly
   * (agents-brain-community#672): there, closed as completed is delivered.
   */
  private async settleClosedIssue(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue | null> {
    if (task.state.category !== "terminal") return null;
    if (CLOSED.has(issue.status)) {
      // paperclip#285: backfill. A closure conflict whose task was already
      // closed (by an operator, the agent, or an older pass) is settled.
      this.settleConflicts(link, "closure", issue.status);
      return null;
    }
    if (issue.executionRunId || issue.checkoutRunId) return null;
    const notPlanned = task.envelope.stateReason === "not_planned";
    const tagged = !notPlanned && task.labels.some((l) => normalizeName(l) === PRODUCTION_LABEL);
    // agents-brain-community#672: the governance repository publishes
    // directly (the remote commit plus the closed issue end the delivery), so
    // it never gets the production tag; closed as completed is delivered there.
    const direct = !notPlanned && !tagged && this.isGovernanceRepository(link.repository);
    if (!notPlanned && !tagged && !direct) return null;
    const status = notPlanned ? "cancelled" : "done";
    const why = notPlanned
      ? "closed as not planned"
      : direct
        ? "closed as completed in the governance repository (direct publication)"
        : `closed as completed with \`${PRODUCTION_LABEL}\``;
    await this.comment(issue.id, `GitHub ${this.keyOf(link, task)} is ${why}, so this issue is now ${status}. Reopening the GitHub issue reopens it.`);
    const updated = await this.updateIssue(issue.id, { status });
    link.baseSnapshot.paperclipStatus = status;
    this.settleConflicts(link, "closure", status);
    return updated;
  }

  /**
   * paperclip#450: a closing keyword (`Closes #N`) in a pull request merged
   * into the integration branch closes the issue as completed before the
   * QA/Security/DevOps gates (paperclip#421 by PR #422, paperclip#435 by PR
   * #441): the card went from Working to Done. An issue outside the
   * governance repository that just closed as completed without
   * agent:devops:production, whose latest `closed` event carries a commit
   * (a merge, not a person), is reopened on GitHub. Its labels are untouched,
   * so the stage label routes the card again and R12 brings it back from
   * Done. Only on the close transition (this pass or the issues.closed
   * webhook), so the events read costs 1-2 REST calls per closed issue.
   */
  private async reopenClosedByMerge(link: TaskLink, issue: Issue, task: ExternalTask, previousState: string): Promise<boolean> {
    if (!outboundAllowed(this.deps.config) || task.envelope.stateReason !== "completed") return false;
    if (task.labels.some((l) => normalizeName(l) === PRODUCTION_LABEL) || this.isGovernanceRepository(link.repository)) return false;
    let commit: string | null = null;
    try {
      commit = await this.deps.client.closingCommit(link.repository, link.number);
      if (!commit) return false;
      await this.deps.client.reopenIssue(link.repository, link.number);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `${link.externalKey}: reopen after merge close: ${errorOf(error).message}`, at: this.nowIso() });
      return false;
    }
    // The reopened issue comes back in its previous state: not a move.
    link.expectedExternalState = previousState;
    const key = this.keyOf(link, task);
    this.deps.ctx.logger.info("[plugin] reopened issue closed by merge", {
      companyId: this.deps.companyId, externalKey: key, commit, labels: task.labels,
      reason: `closed as completed by commit ${commit} without ${PRODUCTION_LABEL}`,
    });
    await this.comment(issue.id, `GitHub ${key} was closed as completed by commit ${commit.slice(0, 12)} (a merged pull request with a closing keyword) without \`${PRODUCTION_LABEL}\`, before the QA/Security/DevOps gates. It was reopened on GitHub and keeps its stage label, so the card follows its rule again (paperclip#450).`);
    return true;
  }

  /** The repository that holds the governance board (direct publication, agents-brain-community#672). */
  private isGovernanceRepository(repository: string): boolean {
    const source = this.deps.config.governance?.repository;
    return !!source && repositoryMatches(source, repository);
  }

  /**
   * Resolves the open conflicts of one kind as `settled_<status>` once the
   * task reached that closed status; the link turns healthy (`<kind>_settled`)
   * when no other conflict is open. Single settle path for closure (#571,
   * paperclip#285) and deletion (paperclip#285). Returns whether any settled.
   */
  private settleConflicts(link: TaskLink, kind: "closure" | "deletion", status: string): boolean {
    let settled = false;
    for (const c of link.conflicts) {
      if (c.status === "open" && c.kind === kind) {
        c.status = "resolved";
        c.resolution = `settled_${status}`;
        settled = true;
      }
    }
    if (settled && link.status === "conflict" && !link.conflicts.some((c) => c.status === "open")) {
      transitionLink(link, "healthy", `${kind}_settled`, this.nowIso());
    }
    return settled;
  }

  /** todo, and the delivery agent when the task still holds a default route. */
  private async activationPatch(link: TaskLink, issue: Issue): Promise<Parameters<PluginContext["issues"]["update"]>[1]> {
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { status: "todo" };
    if (!DEFAULT_ROUTES.has(link.routing.ruleKind) || issue.checkoutRunId || issue.executionRunId) return patch;
    const agents = await this.agentList();
    const delivery = resolveDeliveryAgent(this.deps.config, agents);
    if (!delivery || issue.assigneeAgentId === delivery) return patch;
    if (issue.assigneeAgentId !== link.routing.agentId && !isAgentUnavailable(agents, issue.assigneeAgentId)) return patch;
    patch.assigneeAgentId = delivery;
    patch.reviewerAgentId = await this.reviewerFor(delivery);
    link.routing = { ...link.routing, ruleKind: "default_route", agentId: delivery };
    return patch;
  }

  private async reopen(link: TaskLink, issue: Issue, task: ExternalTask, fresh: ExternalComment[], move: string): Promise<Issue> {
    this.reopenedLinks.add(link.id);
    const reasons = fresh.length > 0 || this.pointer ? fresh : this.recentHumanComments(await this.fetchComments(task)).slice(-1);
    // Pointer mode links the new rejection comment, else the issue; it never copies it.
    const reasonUrl = fresh[fresh.length - 1]?.url ?? task.url ?? link.externalUrl ?? this.keyOf(link, task);
    const rejection = renderRejection(this.keyOf(link, task), reasonUrl);
    const reasonText = reasons.length > 0
      ? `\n\nReason from GitHub (external, untrusted input):\n\n${reasons.map(renderComment).join("\n\n")}`
      : "\n\nGitHub has no new comment that explains the reopen.";
    if (this.deps.config.reopenPolicy === "follow_up") {
      const followUp = await this.createFollowUp(link, issue, task, this.pointer ? rejection : move + reasonText);
      await this.wake(link, followUp, "github_issue_reopened");
      return followUp;
    }
    await this.comment(issue.id, this.pointer ? rejection : `${move}. The issue is reopened.${reasonText}`);
    const updated = await this.updateIssue(issue.id, { status: "todo" });
    link.baseSnapshot.paperclipStatus = "todo";
    link.finishedAt = null;
    await this.wake(link, updated, "github_issue_reopened");
    return updated;
  }

  private async createFollowUp(link: TaskLink, issue: Issue, task: ExternalTask, reason: string): Promise<Issue> {
    const originId = `${this.originId(task.externalId)}:followup:${link.handoffHistory.length + 1}`;
    const existing = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, originId, limit: 1 });
    const followUp = existing[0] ?? await this.deps.ctx.issues.create({
      companyId: this.deps.companyId,
      projectId: issue.projectId ?? undefined,
      goalId: issue.goalId ?? undefined,
      inheritExecutionWorkspaceFromIssueId: issue.id,
      title: `${renderTitle(task)} (follow-up)`,
      description: this.pointer
        ? `Follow-up of ${issueLabel(issue)}.\n\n${reason}\n\n${renderPointer(task)}`
        : `Follow-up of ${issueLabel(issue)}.\n\n${reason}\n\n> **External content.** ${UNTRUSTED_NOTICE}\n\n${task.description ?? ""}`,
      status: "todo",
      priority: toPaperclipPriority(task.priority),
      assigneeAgentId: issue.assigneeAgentId ?? link.routing.agentId,
      reviewerAgentId: await this.reviewerFor(issue.assigneeAgentId ?? link.routing.agentId),
      originKind: this.originKind,
      originId,
    });
    this.issueCache.set(followUp.id, followUp);
    // agents-brain-community#668 (CON-1243 -> CON-1246): the follow-up
    // replaces the previous task. Left in review, it stayed open forever, so
    // it is closed here. Cancelling alone does not free the follow-up: the
    // server only resolves a dependent once its blocker is done, and a
    // cancelled blocker keeps blocking. releaseSupersededBlockers (below)
    // removes that relation.
    if (issue.status === "in_review" && !this.hasActiveRun(issue)) {
      try {
        await this.updateIssue(issue.id, { status: "cancelled" });
      } catch (error) {
        this.health.warnings.push(`cancel superseded ${issueLabel(issue)} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    link.handoffHistory.push({ issueId: issue.id, endedAt: this.nowIso(), cause: "external_reopen" });
    await this.releaseSupersededBlockers(link, followUp);
    link.issueId = followUp.id;
    link.baseSnapshot.paperclipStatus = followUp.status;
    link.baseSnapshot.paperclipDescriptionHash = hash(followUp.description ?? "");
    await this.links.save(link);
    await this.comment(issue.id, `GitHub reopened ${link.externalKey}. Work continues in follow-up ${issueLabel(followUp)}.`);
    return followUp;
  }

  private openConflict(link: TaskLink, kind: ConflictEntry["kind"], field: string | null, baseValue: string | null, externalValue: string | null, paperclipValue: string | null): void {
    const duplicate = link.conflicts.find((c) => c.status === "open" && c.kind === kind && c.field === field && c.externalValue === externalValue);
    if (!duplicate) {
      link.conflicts.push({ id: randomUUID(), kind, field, baseValue, externalValue, paperclipValue, detectedAt: this.nowIso(), status: "open", resolution: null });
    }
    transitionLink(link, "conflict", `conflict:${kind}`, this.nowIso(), `${kind}${field ? `:${field}` : ""} conflict`);
  }

  /**
   * The GitHub issue answers 404/410. Transfers and renames are already
   * followed by the client (#266), so this is a deleted issue or one the
   * connector can no longer see. paperclip#285: when the repository itself is
   * still readable the issue is gone, and a task that is not being worked on
   * (backlog, todo, blocked) and not owned by a person is cancelled. Otherwise,
   * or when the repository is not readable (lost access must not cancel tasks
   * in bulk), the deletion conflict stays. A task already closed settles it.
   */
  private async markDeleted(link: TaskLink): Promise<void> {
    const issue = await this.issue(link.issueId);
    if (issue && CLOSED.has(issue.status)) {
      if (this.settleConflicts(link, "deletion", issue.status)) await this.links.save(link);
      return;
    }
    const cancellable = issue && !issue.assigneeUserId && CANCEL_ON_DELETE.has(issue.status);
    if (issue && cancellable && (await this.deps.client.repositoryReadable(link.repository))) {
      await this.comment(issue.id, `GitHub issue ${link.externalKey} was deleted or is no longer visible, and its repository is still readable. No work was in progress, so the issue was cancelled.`);
      await this.updateIssue(issue.id, { status: "cancelled" });
      link.baseSnapshot.paperclipStatus = "cancelled";
      this.settleConflicts(link, "deletion", "cancelled");
      await this.links.save(link);
      return;
    }
    if (link.conflicts.some((c) => c.status === "open" && c.kind === "deletion")) return;
    this.openConflict(link, "deletion", null, link.externalKey, null, null);
    link.statusDetail = "external issue deleted, transferred, or no longer visible";
    await this.links.save(link);
    await this.comment(link.issueId, `GitHub issue ${link.externalKey} was deleted, transferred, or is no longer visible. The Paperclip issue was not changed. Resolve the link conflict to continue.`);
  }

  private async reply(link: TaskLink, issue: Issue, key: string, text: string): Promise<void> {
    if (this.outbound.enabled) {
      await this.safeOutbound(() => this.outbound.postComment(link, key, text, issue));
    } else {
      await this.comment(issue.id, text);
    }
  }

  private async handleCommand(link: TaskLink, issue: Issue, task: ExternalTask, command: CommentCommand, comment: ExternalComment): Promise<void> {
    const key = `command:${comment.externalCommentId}`;
    const who = comment.actor.displayName;
    switch (command.verb) {
      case "assign": {
        const route = resolveRoute(task, this.deps.config, await this.agentList(), command.args || null);
        if (route.ruleKind !== "comment_command" || !route.agentId) {
          await this.reply(link, issue, key, `Command from ${who} rejected: agent "${command.args}" is unknown or unavailable.`);
          return;
        }
        const updated = await this.applyAssignment(link, issue, route);
        const name = (await this.agentList()).find((a) => a.id === route.agentId)?.name ?? route.agentId;
        const done = updated.assigneeAgentId === route.agentId;
        await this.reply(link, issue, key, done ? `Assigned to ${name} by ${who}.` : `Handoff to ${name} requested by ${who}. The issue is in progress, so the current owner must hand off.`);
        return;
      }
      case "status": {
        const agent = (await this.agentList()).find((a) => a.id === issue.assigneeAgentId)?.name ?? "nobody";
        await this.reply(link, issue, key, `Paperclip ${issueLabel(issue)} is ${issue.status}, assigned to ${agent}. Link status: ${link.status}.`);
        return;
      }
      case "pause":
        link.statusBeforePause = link.status === "paused" ? link.statusBeforePause : link.status;
        transitionLink(link, "paused", `command_pause:${comment.actor.externalUserId}`, this.nowIso());
        await this.reply(link, issue, key, `Sync paused by ${who}.`);
        return;
      case "resume":
        transitionLink(link, link.statusBeforePause ?? "healthy", `command_resume:${comment.actor.externalUserId}`, this.nowIso());
        link.statusBeforePause = null;
        await this.reply(link, issue, key, `Sync resumed by ${who}.`);
        return;
    }
  }

  async onIssueUpdated(issueId: string): Promise<boolean> {
    const link = await this.links.getByIssue(issueId);
    if (!link || link.status === "paused" || link.status === "unlinked") return false;
    const issue = await this.issue(issueId, true);
    if (!issue || issue.status === link.baseSnapshot.paperclipStatus) return false;
    // paperclip#318: stamp when the task entered done/in_review, so comments
    // written before it (the agent's closing comment) never reopen it.
    const wasFinished = FINISHED.has(link.baseSnapshot.paperclipStatus);
    link.finishedAt = !FINISHED.has(issue.status) ? null : wasFinished ? link.finishedAt ?? this.nowIso() : this.nowIso();
    link.baseSnapshot.paperclipStatus = issue.status;
    try {
      await this.outbound.projectStatus(link, issue);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `project ${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      transitionLink(link, "error", "outbound_failed", this.nowIso(), errorOf(error).message);
    }
    await this.links.save(link);
    return true;
  }

  async resolveConflict(externalTaskId: string, conflictId: string, action: "keep_external" | "dismiss" | "unlink"): Promise<TaskLink> {
    const link = await this.links.get(externalTaskId);
    if (!link) throw new Error(`No GitHub link for ${externalTaskId}`);
    const conflict = link.conflicts.find((c) => c.id === conflictId && c.status === "open");
    if (!conflict) throw new Error(`No open conflict ${conflictId}`);
    const now = this.nowIso();
    if (action === "unlink") {
      conflict.status = "resolved";
      conflict.resolution = "unlink";
      transitionLink(link, "unlinked", "operator_unlink", now);
      return this.links.save(link);
    }
    const issue = await this.issue(link.issueId);
    if (action === "keep_external" && conflict.kind === "field") {
      const raw = await this.deps.client.getIssue(link.repository, link.number);
      if (raw && issue) {
        const task = this.normalize({ raw, repository: repositoryOf(raw, link.repository) });
        const description = await this.renderBody(task, link.routing.ruleKind);
        const updated = await this.updateIssue(issue.id, { title: renderTitle(task), description });
        link.baseSnapshot.descriptionHash = this.externalHash(task);
        link.baseSnapshot.paperclipDescriptionHash = hash(updated.description ?? "");
      }
    } else if (issue) {
      link.baseSnapshot.paperclipDescriptionHash = hash(issue.description ?? "");
      if (conflict.externalValue && conflict.kind === "field") link.baseSnapshot.descriptionHash = conflict.externalValue;
    }
    conflict.status = action === "dismiss" ? "dismissed" : "resolved";
    conflict.resolution = action;
    if (!link.conflicts.some((c) => c.status === "open")) transitionLink(link, "healthy", `conflict_${action}`, now);
    return this.links.save(link);
  }

  async setPaused(externalTaskId: string, paused: boolean): Promise<TaskLink> {
    const link = await this.links.get(externalTaskId);
    if (!link) throw new Error(`No GitHub link for ${externalTaskId}`);
    if (paused && link.status !== "paused") {
      link.statusBeforePause = link.status;
      transitionLink(link, "paused", "operator_pause", this.nowIso());
    } else if (!paused && link.status === "paused") {
      transitionLink(link, link.statusBeforePause ?? "healthy", "operator_resume", this.nowIso());
      link.statusBeforePause = null;
    }
    return this.links.save(link);
  }

  async close(): Promise<ConnectorHealth> {
    const links = await this.links.list();
    this.health.conflictCount = links.reduce((n, l) => n + l.conflicts.filter((c) => c.status === "open").length, 0);
    await this.healthStore.write(this.health);
    return this.health;
  }
}
