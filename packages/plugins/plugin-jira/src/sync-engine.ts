import { randomUUID } from "node:crypto";
import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { connectorInstanceId, inboundAllowed, type JiraConnectorConfig } from "./config.js";
import { JiraError, type JiraClient, type JiraRawIssue } from "./jira-client.js";
import { HealthStore, LinkStore, recordError, transitionLink } from "./link-store.js";
import { normalizeComment, normalizeIssue, toPaperclipPriority } from "./normalize.js";
import { OutboundEngine, issueLabel } from "./outbound.js";
import { auditAgentRefs, hash, parseCommand, resolveDeliveryAgent, resolveReviewer, resolveRoute, type CommentCommand, type RoutableAgent, type RoutingDecision } from "./routing.js";
import { UNTRUSTED_NOTICE, hasSyncMarker, renderComment, renderNewComments, renderPacket, renderPointer, renderRejection, renderTitle } from "./task-packet.js";
import type { ConnectorHealth, ConflictEntry, ExternalComment, ExternalTask, TaskLink } from "./types.js";
import { PROVIDER_KEY } from "./types.js";

export interface EngineDeps {
  ctx: PluginContext;
  pluginId: string;
  companyId: string;
  config: JiraConnectorConfig;
  client: JiraClient;
  now: () => Date;
}

export type ApplyOutcome = "created" | "updated" | "linked_existing" | "skipped";

const CLOSED = new Set(["done", "cancelled"]);
const REOPENABLE = new Set(["done", "cancelled", "in_review"]);
// A status that reopens a task acts on a finished round only.
const FINISHED = new Set(["done", "in_review"]);
const WAKEABLE = new Set(["todo", "in_progress"]);
const NOT_STARTED = new Set(["backlog", "todo"]);
const DEFAULT_ROUTES = new Set(["default_route", "triage_fallback"]);
// Routes a label picked (#131).
const LABEL_ROUTES = new Set(["label"]);
// Statuses a label route activates to todo; a finished round is reopened.
const LABEL_ACTIVATES = new Set(["backlog", "blocked"]);

function reviewerIds(issue: Issue): string[] {
  return (issue.executionPolicy?.stages ?? [])
    .filter((stage) => stage.type === "review")
    .flatMap((stage) => stage.participants.map((p) => p.agentId ?? ""))
    .filter(Boolean);
}

export function stripOrderBy(jql: string): string {
  return jql.replace(/\border\s+by\b[\s\S]*$/i, "").trim();
}

function errorOf(error: unknown): { category: JiraError["category"]; message: string } {
  if (error instanceof JiraError) return { category: error.category, message: error.message };
  return { category: "provider_payload", message: error instanceof Error ? error.message : String(error) };
}

export class SyncEngine {
  readonly links: LinkStore;
  readonly instanceId: string;
  health!: ConnectorHealth;
  outbound!: OutboundEngine;
  private readonly healthStore: HealthStore;
  private serviceAccountId: string | null = null;
  private agents: RoutableAgent[] | null = null;
  private issueCache = new Map<string, Issue>();
  /** Links reopened during the current inbound pass. */
  private reopenedLinks = new Set<string>();
  // Links inside an updateLinked pass, and those already woken in it (#131).
  private passLinks = new Set<string>();
  private wokenInPass = new Set<string>();

  private constructor(private readonly deps: EngineDeps) {
    this.instanceId = connectorInstanceId(deps.companyId, deps.config);
    this.links = new LinkStore(deps.ctx, deps.companyId, deps.config.siteHost);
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
      links: engine.links,
      health: engine.health,
      instanceId: engine.instanceId,
      now: deps.now,
    });
    engine.serviceAccountId = await engine.resolveServiceAccount();
    return engine;
  }

  private nowIso(): string {
    return this.deps.now().toISOString();
  }

  private get originKind(): `plugin:${string}` {
    return `plugin:${this.deps.pluginId}:jira-task`;
  }

  private originId(externalTaskId: string): string {
    return `jira:${this.deps.config.siteHost}:${externalTaskId}`;
  }

  private async resolveServiceAccount(): Promise<string | null> {
    if (this.deps.config.serviceAccountId) return this.deps.config.serviceAccountId;
    const key = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "jira", stateKey: `service-account:${this.deps.config.siteHost}:${this.deps.config.email}` };
    const cached = await this.deps.ctx.state.get(key);
    if (typeof cached === "string") return cached;
    try {
      const me = await this.deps.client.myself();
      await this.deps.ctx.state.set(key, me.accountId);
      return me.accountId;
    } catch (error) {
      this.health.warnings.push(`could not resolve Jira service account: ${errorOf(error).message}`);
      return null;
    }
  }

  private async agentList(): Promise<RoutableAgent[]> {
    if (!this.agents) {
      const agents = await this.deps.ctx.agents.list({ companyId: this.deps.companyId, limit: 500 });
      this.agents = agents.map((a) => ({ id: a.id, name: a.name, urlKey: a.urlKey, status: a.status }));
    }
    return this.agents;
  }

  private async issue(issueId: string): Promise<Issue | null> {
    const cached = this.issueCache.get(issueId);
    if (cached) return cached;
    const issue = await this.deps.ctx.issues.get(issueId, this.deps.companyId);
    if (issue) this.issueCache.set(issueId, issue);
    return issue;
  }

  /** The issue links to its task in Jira (#69); filled on import and kept current. */
  private async syncExternalUrl(issue: Issue, url: string | null | undefined): Promise<Issue> {
    if (!url || issue.externalUrl === url) return issue;
    return this.updateIssue(issue.id, { externalUrl: url });
  }

  private async updateIssue(issueId: string, patch: Parameters<PluginContext["issues"]["update"]>[1]): Promise<Issue> {
    // ControleOnline fork (#82): an issue has one assignee, so setting the
    // agent clears the user and setting the user clears the agent; otherwise
    // the host rejects the update ("Issue can only have one assignee").
    if (patch.assigneeAgentId && patch.assigneeUserId === undefined) patch = { ...patch, assigneeUserId: null };
    else if (patch.assigneeUserId && patch.assigneeAgentId === undefined) patch = { ...patch, assigneeAgentId: null };
    const updated = await this.deps.ctx.issues.update(issueId, patch, this.deps.companyId);
    this.issueCache.set(issueId, updated);
    return updated;
  }

  private async comment(issueId: string, body: string): Promise<void> {
    await this.deps.ctx.issues.createComment(issueId, body, this.deps.companyId);
  }

  normalize(raw: JiraRawIssue): ExternalTask {
    return normalizeIssue(raw, this.deps.config, this.serviceAccountId);
  }

  private async fetchComments(task: ExternalTask): Promise<ExternalComment[]> {
    const raw = await this.deps.client.listAllComments(task.externalId);
    return raw.map((c) => normalizeComment(c, task, this.deps.config, this.serviceAccountId));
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

  /** The issue body: a pointer to the Jira task, or the legacy full packet. */
  private async renderBody(task: ExternalTask, routedBy: RoutingDecision["ruleKind"], comments?: ExternalComment[]): Promise<string> {
    if (this.pointer) return renderPointer(task);
    const recent = this.recentHumanComments(comments ?? (await this.fetchComments(task)));
    return renderPacket({ task, comments: recent, syncMode: this.deps.config.syncMode, runMode: this.deps.config.runMode, routedBy });
  }

  /** What the issue body depends on. A pointer body changes with the title only. */
  private externalHash(task: ExternalTask): string {
    if (this.pointer) return hash(JSON.stringify(["pointer", task.title]));
    return hash(JSON.stringify([task.title, task.description, task.envelope.acceptanceCriteria, task.envelope.attachments.map((a) => a.id)]));
  }

  /**
   * #69: every issue this connector ever imported links to its task in Jira,
   * finished ones included. Runs once per company (a state flag), on the first
   * sync after the field shipped, inside the sync's engine: one secret
   * resolution and no Jira API calls. The link store gives the URL; an issue
   * with no link left falls back to what the import recorded (origin or title).
   * Only missing or stale links are written, so a rerun changes nothing.
   */
  async backfillExternalUrls(): Promise<number> {
    const flag = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: "jira", stateKey: `external-url-backfill:v1:${this.deps.config.siteHost}` };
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
    // The import titles the issue "[KEY] summary".
    const key = /^\[([A-Z][A-Z0-9_]*-\d+)\]/.exec(issue.title ?? "")?.[1];
    return key && this.deps.config.siteUrl ? `${this.deps.config.siteUrl.replace(/\/+$/, "")}/browse/${key}` : null;
  }

  /**
   * `errors` counts issues that failed; `failed` (#82) is set only when the
   * poll itself could not run (the search failed), which fails the job.
   */
  async poll(full: boolean): Promise<{ created: number; updated: number; reconciled: number; errors: number; failed: boolean }> {
    await this.reportAgentRefs();
    try {
      const backfilled = await this.backfillExternalUrls();
      if (backfilled > 0) this.deps.ctx.logger.info("external links backfilled", { companyId: this.deps.companyId, issues: backfilled });
    } catch (error) {
      this.health.warnings.push(`external link backfill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const stats = { created: 0, updated: 0, reconciled: 0, errors: 0, failed: false };
    const startedAt = this.deps.now();
    if (!inboundAllowed(this.deps.config)) {
      this.health.warnings.push(`syncMode ${this.deps.config.syncMode} skips inbound polling`);
      return stats;
    }
    const base = stripOrderBy(this.deps.config.jql);
    let jql = `(${base}) ORDER BY updated ASC`;
    const cursor = this.health.pollCursor ? new Date(this.health.pollCursor) : null;
    if (!full && cursor && !Number.isNaN(cursor.getTime())) {
      const minutes = Math.ceil((startedAt.getTime() - cursor.getTime()) / 60000) + this.deps.config.pollOverlapMinutes;
      jql = `(${base}) AND updated >= "-${minutes}m" ORDER BY updated ASC`;
    }
    let raws: JiraRawIssue[];
    try {
      raws = await this.deps.client.searchAll(jql);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), at: this.nowIso() });
      stats.errors += 1;
      stats.failed = true;
      return stats;
    }
    const seen = new Set<string>();
    for (const raw of raws) {
      seen.add(String(raw.id));
      try {
        const outcome = await this.applyRaw(raw, true);
        if (outcome === "created" || outcome === "linked_existing") stats.created += 1;
        if (outcome === "updated") stats.updated += 1;
      } catch (error) {
        stats.errors += 1;
        recordError(this.health, { ...errorOf(error), message: `${raw.key}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
    this.health.pollCursor = startedAt.toISOString();
    this.health.lastPollAt = this.nowIso();
    stats.reconciled = await this.reconcile(seen);
    if (stats.errors === 0) {
      // A clean sync clears the error the last failure left behind (#61).
      this.health.lastError = null;
      if (this.health.status !== "paused") this.health.status = "healthy";
    }
    return stats;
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
    let raws: JiraRawIssue[];
    try {
      raws = await this.deps.client.searchAll(`id in (${window.map((l) => l.externalTaskId).join(",")})`);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), at: this.nowIso() });
      return 0;
    }
    const found = new Map(raws.map((r) => [String(r.id), r]));
    let count = 0;
    for (const link of window) {
      try {
        const raw = found.get(link.externalTaskId) ?? (await this.deps.client.getIssue(link.externalTaskId));
        if (!raw) {
          await this.markDeleted(link);
        } else {
          await this.applyRaw(raw, false);
          const fresh = await this.links.get(link.externalTaskId);
          if (fresh) {
            fresh.lastReconcileAt = this.nowIso();
            await this.links.save(fresh);
          }
        }
        count += 1;
      } catch (error) {
        recordError(this.health, { ...errorOf(error), message: `${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
    this.health.lastReconcileAt = this.nowIso();
    return count;
  }

  async applyRaw(raw: JiraRawIssue, fromCandidates: boolean): Promise<ApplyOutcome> {
    const task = this.normalize(raw);
    const link = await this.links.get(task.externalId);
    if (link) return this.updateLinked(link, task);
    // Only a status that opens a task creates one, or a label rule (#131).
    if (!fromCandidates) return "skipped";
    if (task.state.category !== "active" && !(await this.labelOpens(task))) return "skipped";
    if (this.deps.config.syncMode === "observer") return "skipped";
    return this.importTask(task);
  }

  async applyHint(externalTaskId: string): Promise<ApplyOutcome> {
    if (!/^\d+$/.test(externalTaskId)) return "skipped";
    const matches = await this.deps.client.searchAll(`(${stripOrderBy(this.deps.config.jql)}) AND id = ${externalTaskId}`);
    const raw = matches[0] ?? (await this.deps.client.getIssue(externalTaskId));
    if (!raw) return "skipped";
    return this.applyRaw(raw, matches.length > 0);
  }

  private async findExistingIssue(task: ExternalTask): Promise<Issue | null> {
    const found = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, originId: this.originId(task.externalId), limit: 1 });
    return found[0] ?? null;
  }

  /** #131: a task a label rule routes opens like one in an open status. */
  private async labelOpens(task: ExternalTask): Promise<boolean> {
    if (!this.deps.config.labelsWake || task.state.category === "terminal") return false;
    return LABEL_ROUTES.has(resolveRoute(task, this.deps.config, await this.agentList()).ruleKind);
  }

  private initialStatus(task: ExternalTask, route?: RoutingDecision): Issue["status"] {
    if (this.deps.config.runMode !== "symphony_compatible") return "backlog";
    if (task.state.category === "active") return "todo";
    return this.deps.config.labelsWake && route && LABEL_ROUTES.has(route.ruleKind) && task.state.category !== "terminal" ? "todo" : "backlog";
  }

  /**
   * Applies the panel's delivery and reviewer agents to imported issues that
   * are open and not started. An issue moves to the delivery agent only while
   * it still sits with the agent the default route or the triage fallback gave
   * it, so rule-routed and hand-assigned issues stay put. It is idempotent: the
   * host replays configChanged on every worker start. To respect one active
   * issue per agent, it wakes at most one moved issue per agent, and only when
   * that agent has no issue in progress.
   */
  async applyAssignmentConfig(): Promise<{ reassigned: number; reviewersSet: number; woken: number }> {
    const agents = await this.agentList();
    await this.reportAgentRefs();
    const delivery = resolveDeliveryAgent(this.deps.config, agents);
    const moved = new Map<string, Array<{ link: TaskLink; issue: Issue }>>();
    let reassigned = 0;
    let reviewersSet = 0;
    for (const link of await this.links.list()) {
      if (link.status === "unlinked") continue;
      const issue = await this.issue(link.issueId);
      if (!issue || !NOT_STARTED.has(issue.status) || issue.checkoutRunId || issue.executionRunId) continue;
      const patch: Parameters<PluginContext["issues"]["update"]>[1] = {};
      let assignee = issue.assigneeAgentId ?? null;
      if (delivery && assignee !== delivery && DEFAULT_ROUTES.has(link.routing.ruleKind) && assignee === link.routing.agentId) {
        patch.assigneeAgentId = delivery;
        assignee = delivery;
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
        link.routing = { ...link.routing, ruleKind: "default_route", agentId: patch.assigneeAgentId };
        const name = agents.find((a) => a.id === patch.assigneeAgentId)?.name ?? patch.assigneeAgentId;
        await this.comment(issue.id, `Reassigned to ${name}: it is the delivery agent in the connector settings.`);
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

  /** Surfaces settings that reference missing or unavailable agents (paperclip#35). */
  private async reportAgentRefs(): Promise<void> {
    for (const warning of auditAgentRefs(this.deps.config, await this.agentList())) {
      if (!this.health.warnings.includes(warning)) this.health.warnings.push(warning);
    }
  }

  /** The configured reviewer for a task the given agent executes, if any. */
  private async reviewerFor(assigneeAgentId: string | null): Promise<string | undefined> {
    const reviewer = resolveReviewer(this.deps.config, await this.agentList(), assigneeAgentId);
    for (const warning of reviewer.warnings) if (!this.health.warnings.includes(warning)) this.health.warnings.push(warning);
    return reviewer.agentId ?? undefined;
  }

  async importTask(task: ExternalTask): Promise<ApplyOutcome> {
    const route = resolveRoute(task, this.deps.config, await this.agentList());
    if (!route.agentId) {
      const why = route.warnings.length > 0 ? ` (${route.warnings.join("; ")})` : "";
      throw new JiraError("config_invalid", `no available routing target for ${task.externalKey}${why}; configure routing.deliveryAgent with an active agent`);
    }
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
      externalWorkspaceId: this.deps.config.siteHost,
      externalProjectId: task.envelope.projectKey,
      externalTaskId: task.externalId,
      externalKey: task.externalKey,
      externalUrl: task.url,
      originSide: existing ? "manual_link" : "external",
      syncMode: this.deps.config.syncMode,
      runMode: this.deps.config.runMode,
      fieldPolicy: { title: "external", description: "external", priority: "external", labels: "external", dueAt: "external", state: "shared" },
      baseSnapshot: {
        title: task.title,
        descriptionHash: this.externalHash(task),
        paperclipDescriptionHash: hash(issue.description ?? ""),
        stateName: task.state.name,
        stateCategory: task.state.category,
        paperclipStatus: issue.status,
      },
      lastExternalRevision: task.revision,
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
    await this.links.save(link);
    await this.reportRouting(link, issue, route);
    try {
      await this.outbound.postBacklink(link, issue);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `backlink ${task.externalKey}: ${errorOf(error).message}`, at: now });
    }
    transitionLink(link, "healthy", "first_sync_ok", now);
    await this.links.save(link);
    if (task.state.category === "active" || (this.deps.config.labelsWake && LABEL_ROUTES.has(route.ruleKind))) await this.wake(link, issue, "jira_task_imported");
    await this.deps.ctx.activity.log({
      companyId: this.deps.companyId,
      message: `Imported Jira ${task.externalKey} as ${issueLabel(issue)}`,
      entityType: "issue",
      entityId: issue.id,
      metadata: { connectorInstanceId: this.instanceId, providerKey: PROVIDER_KEY, linkId: link.id, externalTaskId: task.externalId, externalKey: task.externalKey, routedBy: route.ruleKind, idempotencyKey: this.originId(task.externalId) },
    });
    return existing ? "linked_existing" : "created";
  }

  private async reportRouting(link: TaskLink, issue: Issue, route: RoutingDecision): Promise<void> {
    for (const warning of route.warnings) this.health.warnings.push(`${link.externalKey}: ${warning}`);
    if (!route.unresolved) return;
    const text = `No routing rule matched Jira ${link.externalKey}. The task went to the triage agent.`;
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

  private async wake(link: TaskLink, issue: Issue, reason: string): Promise<void> {
    if (this.deps.config.runMode !== "symphony_compatible" || !issue.assigneeAgentId || !WAKEABLE.has(issue.status)) return;
    // One wake per sync pass of a link, whatever moved (label, status, comment).
    if (this.wokenInPass.has(link.id)) return;
    const now = this.deps.now().getTime();
    if (link.lastWakeAt && now - new Date(link.lastWakeAt).getTime() < this.deps.config.wakeDebounceSeconds * 1000) return;
    try {
      await this.deps.ctx.issues.requestWakeup(issue.id, this.deps.companyId, {
        reason,
        contextSource: "jira.sync",
        idempotencyKey: `jira:${link.id}:${reason}:${link.lastExternalRevision ?? ""}`,
      });
      link.lastWakeAt = new Date(now).toISOString();
      if (this.passLinks.has(link.id)) this.wokenInPass.add(link.id);
    } catch (error) {
      this.health.warnings.push(`wake ${link.externalKey} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async updateLinked(link: TaskLink, task: ExternalTask): Promise<ApplyOutcome> {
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
    const now = this.nowIso();
    const observer = this.deps.config.syncMode === "observer";
    const fresh = observer ? [] : await this.importNewComments(link, issue, task);
    issue = (await this.issue(link.issueId)) ?? issue;
    issue = await this.syncExternalUrl(issue, task.url);

    if (!observer) issue = await this.syncFields(link, issue, task);
    if (!observer) issue = await this.syncRouting(link, issue, task);
    const moved = link.baseSnapshot.stateName !== task.state.name;
    if (!observer) issue = await this.syncState(link, issue, task, fresh);
    if (!observer && !moved) issue = await this.alignClosedMirror(link, issue, task);
    const reopened = this.reopenedLinks.delete(link.id);
    if (!observer && !reopened) issue = await this.reactToComments(link, issue, task, fresh);

    link.baseSnapshot.stateName = task.state.name;
    link.baseSnapshot.stateCategory = task.state.category;
    link.lastExternalRevision = task.revision;
    link.lastInboundAt = now;
    link.externalKey = task.externalKey;
    link.externalUrl = task.url;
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
      const command = parseCommand(comment.body);
      if (command) {
        await this.handleCommand(link, issue, task, command, comment);
        continue;
      }
      if (!this.pointer) await this.comment(issue.id, `**Jira comment** (external, untrusted input)\n\n${renderComment(comment)}`);
      fresh.push(comment);
    }
    return fresh;
  }

  /**
   * New human comments (no echo, no command) that no status move answered in
   * this pass. On an issue done or in review they reopen it, like a rejection;
   * otherwise they wake the assignee. In pointer mode the note only points at
   * the Jira task; it never copies the comment.
   */
  private async reactToComments(link: TaskLink, issue: Issue, task: ExternalTask, fresh: ExternalComment[]): Promise<Issue> {
    if (fresh.length === 0) return issue;
    const symphony = this.deps.config.runMode === "symphony_compatible";
    if (this.deps.config.reopenOnExternalComment && symphony && FINISHED.has(issue.status)) {
      return this.reopen(link, issue, task, fresh, `New Jira comment on ${link.externalKey}`);
    }
    if (this.pointer) {
      const url = fresh[fresh.length - 1]!.url ?? task.url ?? link.externalUrl ?? link.externalTaskId;
      await this.comment(issue.id, renderNewComments(task.externalKey ?? link.externalKey ?? link.externalTaskId, url));
    }
    if (this.deps.config.wakeOnExternalComment) await this.wake(link, issue, "jira_external_comment");
    return issue;
  }

  private async syncFields(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
    const externalHash = this.externalHash(task);
    if (externalHash === link.baseSnapshot.descriptionHash) return issue;
    const paperclipHash = hash(issue.description ?? "");
    const edited = paperclipHash !== link.baseSnapshot.paperclipDescriptionHash;
    // A pointer holds no Jira content, so a Paperclip edit is kept without a conflict.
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
    const route = resolveRoute(task, this.deps.config, await this.agentList());
    if (route.fingerprint === link.routing.fingerprint || !route.agentId) return issue;
    link.routing.fingerprint = route.fingerprint;
    for (const warning of route.warnings) this.health.warnings.push(`${link.externalKey}: ${warning}`);
    // #131: a label added, removed, or switched routes like a status move.
    const labelDriven = this.deps.config.labelsWake && (LABEL_ROUTES.has(route.ruleKind) || LABEL_ROUTES.has(link.routing.ruleKind));
    if (!labelDriven && (route.ruleKind === "default_route" || route.ruleKind === "triage_fallback")) return issue;
    // #92: the same decision as before is not a new routing. A change that
    // leaves the rule's agent as it was (another label, an assignee, a field)
    // keeps whoever Paperclip assigned since (verdict, escalation, hand-off).
    if (route.agentId === link.routing.agentId && route.ruleKind === link.routing.ruleKind) return issue;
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
    const activate = this.deps.config.runMode === "symphony_compatible" && LABEL_ROUTES.has(route.ruleKind);
    const name = (await this.agentList()).find((a) => a.id === agentId)?.name ?? agentId;
    if (issue.status === "in_progress" && issue.assigneeAgentId !== agentId) {
      await this.comment(issue.id, `Jira routing (${route.ruleKind}) now points to ${name}. The current owner should hand off this issue.`);
      return issue;
    }
    link.routing = { ruleKind: route.ruleKind, agentId, fingerprint: link.routing.fingerprint };
    let updated = issue;
    if (issue.assigneeAgentId !== agentId) {
      updated = await this.updateIssue(issue.id, { assigneeAgentId: agentId, reviewerAgentId: await this.reviewerFor(agentId) });
      await this.comment(issue.id, `Jira ${link.externalKey} labels (${route.ruleKind}) route this issue to ${name}.`);
    }
    if (!activate) {
      await this.wake(link, updated, "jira_label_routed");
      return updated;
    }
    if (FINISHED.has(updated.status)) return this.reopen(link, updated, task, [], `Jira ${link.externalKey} labels route it to ${name}`);
    if (LABEL_ACTIVATES.has(updated.status)) {
      updated = await this.updateIssue(updated.id, { status: "todo" });
      link.baseSnapshot.paperclipStatus = "todo";
    }
    await this.wake(link, updated, "jira_label_routed");
    return updated;
  }

  private async applyAssignment(link: TaskLink, issue: Issue, route: RoutingDecision): Promise<Issue> {
    if (!route.agentId || issue.assigneeAgentId === route.agentId) {
      link.routing = { ...link.routing, ruleKind: route.ruleKind, agentId: route.agentId ?? link.routing.agentId };
      return issue;
    }
    const target = (await this.agentList()).find((a) => a.id === route.agentId);
    if (issue.status === "in_progress") {
      await this.comment(issue.id, `Jira routing (${route.ruleKind}) now points to ${target?.name ?? route.agentId}. The current owner should hand off this issue.`);
      return issue;
    }
    link.routing = { ruleKind: route.ruleKind, agentId: route.agentId, fingerprint: link.routing.fingerprint };
    return this.updateIssue(issue.id, { assigneeAgentId: route.agentId });
  }

  /**
   * Reacts to a move between Jira statuses. Only the panel's status lists act:
   * an open status activates the task (assigned to the delivery agent when it
   * still holds a default route, todo, woken) or reopens a finished one; a
   * reopen status reopens a task that is done or in review; a Done-category
   * status may close or conflict. Any other status is idle. A change of the
   * lists alone is not a move, so saving the settings never reopens tasks.
   */
  private async syncState(link: TaskLink, issue: Issue, task: ExternalTask, fresh: ExternalComment[]): Promise<Issue> {
    const prev = link.baseSnapshot;
    const next = task.state;
    if (prev.stateName === next.name) return issue;
    if (link.expectedExternalState && link.expectedExternalState === next.name) {
      link.expectedExternalState = null;
      return issue;
    }
    link.expectedExternalState = null;
    const symphony = this.deps.config.runMode === "symphony_compatible";
    const move = `Jira ${link.externalKey} moved from "${prev.stateName}" to "${next.name}"`;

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
        await this.wake(link, updated, "jira_task_active");
        return updated;
      }
      await this.wake(link, issue, "jira_task_active");
      return issue;
    }

    if (next.category === "terminal") {
      if (CLOSED.has(issue.status)) return issue;
      if (this.deps.config.allowAutoClose && (issue.status === "backlog" || issue.status === "todo")) {
        await this.comment(issue.id, `${move}. Auto-close is on and no work started, so the issue was closed.`);
        return this.updateIssue(issue.id, { status: "done" });
      }
      this.openConflict(link, "closure", "state", prev.stateName, next.name, issue.status);
      await this.comment(issue.id, `${move} (a terminal state) while this issue is ${issue.status}. The link is in conflict until an operator or the assignee resolves it.`);
      return issue;
    }
    return issue;
  }

  /**
   * #94: the Jira task sits in an open status (no move) while its Paperclip
   * issue is closed, so neither side would ever act. A cancelled issue is
   * reopened once by the reopen policy; a done issue whose Jira status did
   * not follow (protected status, closure left to Jira users, no transition)
   * is reported on the panel instead of reopening finished work.
   */
  private async alignClosedMirror(link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
    if (task.state.category !== "active" || !CLOSED.has(issue.status) || link.status === "conflict") return issue;
    const key = `${link.id}:realign:${issue.id}:${task.state.name.trim().toLowerCase()}`;
    const stalled = `${link.externalKey}: Jira is "${task.state.name}" while ${issueLabel(issue)} is ${issue.status}`;
    if (issue.status === "done" || this.deps.config.runMode !== "symphony_compatible" || link.outboundKeys.includes(key)) {
      if (!this.health.warnings.includes(stalled)) this.health.warnings.push(stalled);
      return issue;
    }
    link.outboundKeys.push(key);
    return this.reopen(link, issue, task, [],
      `Jira ${link.externalKey} is in "${task.state.name}", an open status, while this issue was cancelled`);
  }

  /** todo, and the delivery agent when the task still holds a default route. */
  private async activationPatch(link: TaskLink, issue: Issue): Promise<Parameters<PluginContext["issues"]["update"]>[1]> {
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { status: "todo" };
    if (!DEFAULT_ROUTES.has(link.routing.ruleKind) || issue.checkoutRunId || issue.executionRunId) return patch;
    const agents = await this.agentList();
    const delivery = resolveDeliveryAgent(this.deps.config, agents);
    if (!delivery || issue.assigneeAgentId === delivery) return patch;
    const holder = agents.find((a) => a.id === issue.assigneeAgentId);
    const holderGone = !holder || ["paused", "terminated", "pending_approval"].includes(holder.status);
    if (issue.assigneeAgentId !== link.routing.agentId && !holderGone) return patch;
    patch.assigneeAgentId = delivery;
    patch.reviewerAgentId = await this.reviewerFor(delivery);
    link.routing = { ...link.routing, ruleKind: "default_route", agentId: delivery };
    return patch;
  }

  private async reopen(link: TaskLink, issue: Issue, task: ExternalTask, fresh: ExternalComment[], move: string): Promise<Issue> {
    this.reopenedLinks.add(link.id);
    let reasons = fresh;
    if (reasons.length === 0 && !this.pointer) {
      const latest = this.recentHumanComments(await this.fetchComments(task)).slice(-1);
      reasons = latest;
    }
    // Pointer mode links the new rejection comment, else the task; it never copies it.
    const reasonUrl = fresh[fresh.length - 1]?.url ?? task.url ?? link.externalUrl ?? link.externalTaskId;
    const rejection = renderRejection(task.externalKey ?? link.externalKey ?? link.externalTaskId, reasonUrl);
    const reasonText = reasons.length > 0
      ? `\n\nReason from Jira (external, untrusted input):\n\n${reasons.map(renderComment).join("\n\n")}`
      : "\n\nJira has no new comment that explains the reopen.";
    if (this.deps.config.reopenPolicy === "follow_up") {
      const followUp = await this.createFollowUp(link, issue, task, this.pointer ? rejection : move + reasonText);
      await this.wake(link, followUp, "jira_task_reopened");
      return followUp;
    }
    await this.comment(issue.id, this.pointer ? rejection : `${move}. The issue is reopened.${reasonText}`);
    const updated = await this.updateIssue(issue.id, { status: "todo" });
    link.baseSnapshot.paperclipStatus = "todo";
    await this.wake(link, updated, "jira_task_reopened");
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
    link.handoffHistory.push({ issueId: issue.id, endedAt: this.nowIso(), cause: "external_reopen" });
    link.issueId = followUp.id;
    link.baseSnapshot.paperclipStatus = followUp.status;
    link.baseSnapshot.paperclipDescriptionHash = hash(followUp.description ?? "");
    await this.links.save(link);
    await this.comment(issue.id, `Jira reopened ${link.externalKey}. Work continues in follow-up ${issueLabel(followUp)}.`);
    return followUp;
  }

  private openConflict(link: TaskLink, kind: ConflictEntry["kind"], field: string | null, baseValue: string | null, externalValue: string | null, paperclipValue: string | null): void {
    const duplicate = link.conflicts.find((c) => c.status === "open" && c.kind === kind && c.field === field && c.externalValue === externalValue);
    if (!duplicate) {
      link.conflicts.push({ id: randomUUID(), kind, field, baseValue, externalValue, paperclipValue, detectedAt: this.nowIso(), status: "open", resolution: null });
    }
    transitionLink(link, "conflict", `conflict:${kind}`, this.nowIso(), `${kind}${field ? `:${field}` : ""} conflict`);
  }

  private async markDeleted(link: TaskLink): Promise<void> {
    if (link.conflicts.some((c) => c.status === "open" && c.kind === "deletion")) return;
    this.openConflict(link, "deletion", null, link.externalKey, null, null);
    link.statusDetail = "external task deleted";
    await this.links.save(link);
    await this.comment(link.issueId, `Jira task ${link.externalKey} was deleted or is no longer visible. The Paperclip issue was not changed. Resolve the link conflict to continue.`);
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
    const issue = await this.issue(issueId);
    if (!issue || issue.status === link.baseSnapshot.paperclipStatus) return false;
    const previousStatus = link.baseSnapshot.paperclipStatus;
    link.baseSnapshot.paperclipStatus = issue.status;
    try {
      await this.outbound.projectStatus(link, issue);
      if (link.status === "error" && link.transitions.at(-1)?.cause === "outbound_failed") {
        transitionLink(link, "healthy", "outbound_retried", this.nowIso());
      }
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `project ${link.externalKey}: ${errorOf(error).message}`, at: this.nowIso() });
      transitionLink(link, "error", "outbound_failed", this.nowIso(), errorOf(error).message);
      // Not projected yet: keep the old status so a retry projects it (#61).
      link.baseSnapshot.paperclipStatus = previousStatus;
      await this.links.save(link);
      throw error;
    }
    await this.links.save(link);
    return true;
  }

  async resolveConflict(externalTaskId: string, conflictId: string, action: "keep_external" | "dismiss" | "unlink"): Promise<TaskLink> {
    const link = await this.links.get(externalTaskId);
    if (!link) throw new Error(`No Jira link for ${externalTaskId}`);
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
      const raw = await this.deps.client.getIssue(externalTaskId);
      if (raw && issue) {
        const task = this.normalize(raw);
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
    if (!link) throw new Error(`No Jira link for ${externalTaskId}`);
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
