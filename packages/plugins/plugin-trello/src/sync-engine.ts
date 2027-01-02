import { createHash, randomUUID } from "node:crypto";
import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { connectorInstanceId, type TrelloConnectorConfig } from "./config.js";
import { HealthStore, LinkStore, STATE_NAMESPACE, recordError, transitionLink } from "./link-store.js";
import { ListIndex, listMatches, normalizeCard, normalizeComment } from "./normalize.js";
import { OutboundEngine, issueLabel } from "./outbound.js";
import { isAgentUnavailable, noRouteMessage, resolveDeliveryAgent, resolveReviewer, resolveRoute, unusableRoutingTargets, type RoutableAgent, type RoutingDecision } from "./routing.js";
import { UNTRUSTED_NOTICE, hasSyncMarker, renderComment, renderNewComments, renderPacket, renderPointer, renderRejection, renderTitle } from "./task-packet.js";
import { TrelloError, type TrelloClient } from "./trello-client.js";
import type { CardLink, ConnectorHealth, ExternalCard, ExternalComment } from "./types.js";
import { PROVIDER_KEY } from "./types.js";

export interface EngineDeps {
  ctx: PluginContext;
  pluginId: string;
  companyId: string;
  config: TrelloConnectorConfig;
  client: TrelloClient;
  now: () => Date;
}

export type ApplyOutcome = "created" | "linked_existing" | "updated" | "skipped";

export interface PollStats {
  created: number;
  updated: number;
  reconciled: number;
  errors: number;
}

/** Reopened by an open list. */
const REOPENABLE = new Set(["done", "cancelled", "in_review"]);
/** Reopened by a reopen list. */
const FINISHED = new Set(["done", "in_review"]);
const DEFAULT_ROUTES = new Set(["default_route", "triage_fallback"]);
const WAKEABLE = new Set(["todo", "in_progress"]);
const RULE_ROUTES = new Set(["label", "list", "member"]);
// Statuses a label route activates to todo; a finished round is reopened (#131).
const LABEL_ACTIVATES = new Set(["backlog", "blocked"]);

function labelsKey(card: ExternalCard): string {
  return [...card.labels].sort().join(",");
}
const INACTIVE_LINKS = new Set(["paused", "unlinked"]);

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function errorOf(error: unknown): { category: TrelloError["category"]; message: string } {
  if (error instanceof TrelloError) return { category: error.category, message: error.message };
  return { category: "provider_payload", message: error instanceof Error ? error.message : String(error) };
}

export class SyncEngine {
  readonly links: LinkStore;
  readonly instanceId: string;
  health!: ConnectorHealth;
  outbound!: OutboundEngine;
  private readonly healthStore: HealthStore;
  private agents: RoutableAgent[] | null = null;
  private listIndex: ListIndex | null = null;
  private issueCache = new Map<string, Issue>();
  /** Links reopened during the current inbound pass. */
  private reopenedLinks = new Set<string>();
  // Links inside an updateLinked pass, and those already woken in it (#131).
  private passLinks = new Set<string>();
  private wokenInPass = new Set<string>();

  private constructor(private readonly deps: EngineDeps) {
    this.instanceId = connectorInstanceId(deps.companyId, deps.config);
    this.links = new LinkStore(deps.ctx, deps.companyId, deps.config.board);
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
      lists: () => engine.lists(),
      now: deps.now,
    });
    return engine;
  }

  private nowIso(): string {
    return this.deps.now().toISOString();
  }

  private get originKind(): `plugin:${string}` {
    return `plugin:${this.deps.pluginId}:trello-card`;
  }

  private originId(cardId: string): string {
    return `trello:${cardId}`;
  }

  private warn(message: string): void {
    if (!this.health.warnings.includes(message)) this.health.warnings.push(message);
  }

  async lists(): Promise<ListIndex> {
    if (!this.listIndex) this.listIndex = new ListIndex(await this.deps.client.getLists(this.deps.config.board));
    return this.listIndex;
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

  /** The issue links to its task in Trello (#69); filled on import and kept current. */
  private async syncExternalUrl(issue: Issue, url: string | null | undefined): Promise<Issue> {
    if (!url || issue.externalUrl === url) return issue;
    return this.updateIssue(issue.id, { externalUrl: url });
  }

  private async updateIssue(issueId: string, patch: Parameters<PluginContext["issues"]["update"]>[1]): Promise<Issue> {
    const updated = await this.deps.ctx.issues.update(issueId, patch, this.deps.companyId);
    this.issueCache.set(issueId, updated);
    return updated;
  }

  private async comment(issueId: string, body: string): Promise<void> {
    await this.deps.ctx.issues.createComment(issueId, body, this.deps.companyId);
  }

  private isOpenList(card: Pick<ExternalCard, "listId" | "listName">): boolean {
    return listMatches(this.deps.config.openStatuses, card.listId, card.listName);
  }

  private isReopenList(card: Pick<ExternalCard, "listId" | "listName">): boolean {
    return listMatches(this.deps.config.reopenStatuses, card.listId, card.listName);
  }

  private async cardComments(card: ExternalCard): Promise<ExternalComment[]> {
    const raw = await this.deps.client.getCardComments(card.cardId);
    return raw
      .map((a) => normalizeComment(a, card.url))
      .filter((c): c is ExternalComment => c !== null)
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  }

  private recentHumanComments(comments: ExternalComment[]): ExternalComment[] {
    const max = this.deps.config.maxImportedComments;
    if (max === 0) return [];
    return comments.filter((c) => !hasSyncMarker(c.body)).slice(-max);
  }

  private get pointer(): boolean {
    return this.deps.config.importBody === "pointer";
  }

  /** The issue body: a pointer to the card, or the legacy full packet. */
  private async renderBody(card: ExternalCard, routedBy: RoutingDecision["ruleKind"], comments?: ExternalComment[]): Promise<string> {
    if (this.pointer) return renderPointer(card);
    const recent = this.recentHumanComments(comments ?? (await this.cardComments(card)));
    return renderPacket({ card, comments: recent, syncMode: this.deps.config.syncMode, routedBy });
  }

  /**
   * Card content the issue body depends on; Paperclip backlinks on the card do
   * not count. A pointer body changes with the title only.
   */
  private externalHash(card: ExternalCard): string {
    if (this.pointer) return hash(JSON.stringify(["pointer", card.title]));
    const base = this.deps.config.paperclipBaseUrl;
    const attachments = card.attachments.filter((a) => !base || !a.url.startsWith(base)).map((a) => a.id);
    return hash(JSON.stringify([card.title, card.description, attachments]));
  }

  /**
   * #69: every issue this connector ever imported links to its task in Trello,
   * finished ones included. Runs once per company (a state flag), on the first
   * sync after the field shipped, inside the sync's engine: one secret
   * resolution and no Trello API calls. The link store gives the URL; an issue
   * with no link left falls back to what the import recorded (origin or title).
   * Only missing or stale links are written, so a rerun changes nothing.
   */
  async backfillExternalUrls(): Promise<number> {
    const flag = { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: STATE_NAMESPACE, stateKey: `external-url-backfill:v1:trello` };
    if (await this.deps.ctx.state.get(flag)) return 0;
    const byIssue = new Map<string, string>();
    for (let offset = 0, page = 0; page < 100; page += 1, offset += 1000) {
      const links = await this.links.list(1000, offset);
      if (links.length === 0) break;
      for (const link of links) if (link.issueId && link.cardUrl) byIssue.set(link.issueId, link.cardUrl);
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
    const prefix = "trello:";
    const cardId = issue.originId?.startsWith(prefix) ? issue.originId.slice(prefix.length) : "";
    return /^[A-Za-z0-9]+$/.test(cardId) ? `https://trello.com/c/${cardId}` : null;
  }

  async poll(full: boolean): Promise<PollStats> {
    try {
      const backfilled = await this.backfillExternalUrls();
      if (backfilled > 0) this.deps.ctx.logger.info("external links backfilled", { companyId: this.deps.companyId, issues: backfilled });
    } catch (error) {
      this.health.warnings.push(`external link backfill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      // #287: a dead routing target shows in health on every poll, not only when a card fails to import.
      for (const w of unusableRoutingTargets(this.deps.config, await this.agentList())) this.warn(`routing: ${w}`);
    } catch (error) {
      this.warn(`routing target check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const stats: PollStats = { created: 0, updated: 0, reconciled: 0, errors: 0 };
    const startedAt = this.deps.now();
    const board = this.deps.config.board;
    let cards: ExternalCard[];
    const commentsByCard = new Map<string, ExternalComment[]>();
    try {
      const lists = await this.lists();
      cards = (await this.deps.client.getOpenCards(board)).map((raw) => normalizeCard(raw, lists));
      const overlapMs = this.deps.config.pollOverlapMinutes * 60_000;
      const cursor = this.health.pollCursor ? new Date(this.health.pollCursor) : null;
      const since = full ? null : new Date((cursor && !Number.isNaN(cursor.getTime()) ? cursor : startedAt).getTime() - overlapMs).toISOString();
      const urls = new Map(cards.map((c) => [c.cardId, c.url]));
      for (const raw of await this.deps.client.getBoardComments(board, since)) {
        const comment = normalizeComment(raw, urls.get(raw.data?.card?.id ?? "") ?? null);
        if (!comment) continue;
        const list = commentsByCard.get(comment.cardId) ?? [];
        list.push(comment);
        commentsByCard.set(comment.cardId, list);
      }
    } catch (error) {
      recordError(this.health, { ...errorOf(error), at: this.nowIso() });
      stats.errors += 1;
      return stats;
    }
    const seen = new Set<string>();
    for (const card of cards) {
      seen.add(card.cardId);
      try {
        const outcome = await this.applyCard(card, commentsByCard.get(card.cardId) ?? []);
        if (outcome === "created" || outcome === "linked_existing") stats.created += 1;
        if (outcome === "updated") stats.updated += 1;
      } catch (error) {
        stats.errors += 1;
        recordError(this.health, { ...errorOf(error), message: `${card.cardKey}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
    stats.reconciled = await this.reconcileUnseen(seen);
    this.health.pollCursor = startedAt.toISOString();
    this.health.lastPollAt = this.nowIso();
    if (stats.errors === 0) {
      // A clean sync clears the error the last failure left behind, as the Jira connector does.
      this.health.lastError = null;
      this.health.status = "healthy";
    }
    return stats;
  }

  /** Links whose card left the open cards of the board: archived, deleted, or moved to another board. */
  private async reconcileUnseen(seen: Set<string>): Promise<number> {
    const pending = (await this.links.list()).filter((l) => l.status === "healthy" && !seen.has(l.cardId)).slice(0, this.deps.config.reconcileBatchSize);
    let count = 0;
    for (const link of pending) {
      try {
        const raw = await this.deps.client.getCard(link.cardId);
        const lists = await this.lists();
        const card = raw ? normalizeCard(raw, lists) : null;
        if (!card) {
          await this.markGone(link, "missing", `Trello card ${link.cardKey} was deleted or is no longer visible to the connector. The Paperclip issue was not changed.`);
        } else if (card.closed) {
          await this.markGone(link, "archived", `Trello card ${link.cardKey} was archived. The Paperclip issue was not changed; unarchive the card to resume the sync.`);
        } else if (card.boardId && link.boardId && card.boardId !== link.boardId) {
          await this.markGone(link, "missing", `Trello card ${link.cardKey} moved to another board. The Paperclip issue was not changed.`);
        } else {
          await this.applyCard(card, []);
        }
        count += 1;
      } catch (error) {
        recordError(this.health, { ...errorOf(error), message: `${link.cardKey}: ${errorOf(error).message}`, at: this.nowIso() });
      }
    }
    return count;
  }

  private async markGone(link: CardLink, status: "archived" | "missing", note: string): Promise<void> {
    transitionLink(link, status, `card_${status}`, this.nowIso(), note);
    await this.links.save(link);
    await this.comment(link.issueId, note);
  }

  async applyCard(card: ExternalCard, comments: ExternalComment[]): Promise<ApplyOutcome> {
    const link = await this.links.get(card.cardId);
    if (link) return this.updateLinked(link, card, comments);
    if (!this.isOpenList(card) && !(await this.labelOpens(card))) return "skipped";
    return this.importCard(card);
  }

  /** #131: a card a label rule routes opens a task, like one in an open list. */
  private async labelOpens(card: ExternalCard): Promise<boolean> {
    if (!this.deps.config.labelsWake || card.closed) return false;
    return resolveRoute(card, this.deps.config, await this.agentList()).ruleKind === "label";
  }

  private async findExistingIssue(card: ExternalCard): Promise<Issue | null> {
    const found = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, originId: this.originId(card.cardId), limit: 1 });
    return found[0] ?? null;
  }

  private async reviewerFor(assigneeAgentId: string | null): Promise<string | undefined> {
    const reviewer = resolveReviewer(this.deps.config, await this.agentList(), assigneeAgentId);
    reviewer.warnings.forEach((w) => this.warn(w));
    return reviewer.agentId ?? undefined;
  }

  async importCard(card: ExternalCard): Promise<ApplyOutcome> {
    const route = resolveRoute(card, this.deps.config, await this.agentList());
    if (!route.agentId) throw new TrelloError("config_invalid", noRouteMessage(card.cardKey, this.deps.config, route));
    const comments = await this.cardComments(card);
    const existing = await this.findExistingIssue(card);
    const issue = existing ?? await this.deps.ctx.issues.create({
      companyId: this.deps.companyId,
      projectId: this.deps.config.projectId ?? undefined,
      goalId: this.deps.config.goalId ?? undefined,
      title: renderTitle(card),
      description: await this.renderBody(card, route.ruleKind, comments),
      status: "todo",
      priority: "medium",
      assigneeAgentId: route.agentId,
      reviewerAgentId: await this.reviewerFor(route.agentId),
      originKind: this.originKind,
      originId: this.originId(card.cardId),
      externalUrl: card.url ?? undefined,
    });
    this.issueCache.set(issue.id, issue);
    if (existing) await this.syncExternalUrl(issue, card.url);
    const now = this.nowIso();
    const link: CardLink = {
      id: randomUUID(),
      providerKey: PROVIDER_KEY,
      connectorInstanceId: this.instanceId,
      companyId: this.deps.companyId,
      projectId: this.deps.config.projectId,
      goalId: this.deps.config.goalId,
      issueId: issue.id,
      handoffHistory: [],
      boardId: card.boardId,
      cardId: card.cardId,
      cardKey: card.cardKey,
      cardUrl: card.url,
      listId: card.listId,
      listName: card.listName,
      originSide: existing ? "manual_link" : "external",
      syncMode: this.deps.config.syncMode,
      baseSnapshot: {
        title: card.title,
        externalHash: this.externalHash(card),
        paperclipDescriptionHash: hash(issue.description ?? ""),
        paperclipStatus: issue.status,
      },
      lastInboundAt: now,
      lastOutboundAt: null,
      lastWakeAt: null,
      status: "healthy",
      statusBeforePause: null,
      statusDetail: null,
      routing: { ruleKind: route.ruleKind, agentId: route.agentId, labels: labelsKey(card) },
      importedCommentIds: comments.map((c) => c.externalCommentId),
      outboundKeys: [],
      transitions: [{ at: now, from: "healthy", to: "healthy", cause: existing ? "dedupe_linked_existing_issue" : "import" }],
    };
    await this.links.save(link);
    await this.reportRouting(link, issue, route);
    await this.safeOutbound(() => this.outbound.postBacklink(link, issue));
    await this.wake(link, issue, "trello_card_opened");
    await this.links.save(link);
    await this.deps.ctx.activity.log({
      companyId: this.deps.companyId,
      message: `Imported Trello card ${card.cardKey} as ${issueLabel(issue)}`,
      entityType: "issue",
      entityId: issue.id,
      metadata: { connectorInstanceId: this.instanceId, providerKey: PROVIDER_KEY, linkId: link.id, cardId: card.cardId, list: card.listName, routedBy: route.ruleKind, idempotencyKey: this.originId(card.cardId) },
    });
    return existing ? "linked_existing" : "created";
  }

  private async reportRouting(link: CardLink, issue: Issue, route: RoutingDecision): Promise<void> {
    route.warnings.forEach((w) => this.warn(`${link.cardKey}: ${w}`));
    if (!route.unresolved) return;
    const text = `No routing rule matched Trello card ${link.cardKey}. The task went to the triage agent.`;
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

  private async wake(link: CardLink, issue: Issue, reason: string): Promise<void> {
    if (!issue.assigneeAgentId || !WAKEABLE.has(issue.status)) return;
    // One wake per sync pass of a link, whatever moved (label, list, comment).
    if (this.wokenInPass.has(link.id)) return;
    const now = this.deps.now().getTime();
    if (link.lastWakeAt && now - new Date(link.lastWakeAt).getTime() < this.deps.config.wakeDebounceSeconds * 1000) return;
    try {
      await this.deps.ctx.issues.requestWakeup(issue.id, this.deps.companyId, {
        reason,
        contextSource: "trello.sync",
        idempotencyKey: `trello:${link.id}:${reason}:${link.lastInboundAt ?? ""}`,
      });
      link.lastWakeAt = new Date(now).toISOString();
      if (this.passLinks.has(link.id)) this.wokenInPass.add(link.id);
    } catch (error) {
      this.warn(`wake ${link.cardKey} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async updateLinked(link: CardLink, card: ExternalCard, comments: ExternalComment[]): Promise<ApplyOutcome> {
    this.passLinks.add(link.id);
    try {
      return await this.updateLinkedPass(link, card, comments);
    } finally {
      this.passLinks.delete(link.id);
      this.wokenInPass.delete(link.id);
    }
  }

  private async updateLinkedPass(link: CardLink, card: ExternalCard, comments: ExternalComment[]): Promise<ApplyOutcome> {
    if (INACTIVE_LINKS.has(link.status)) return "skipped";
    let issue = await this.issue(link.issueId);
    if (!issue) {
      this.warn(`${link.cardKey}: linked Paperclip issue ${link.issueId} is missing`);
      return "skipped";
    }
    const now = this.nowIso();
    if (link.status !== "healthy") transitionLink(link, "healthy", "card_visible_again", now);
    const fresh = await this.importNewComments(link, issue, comments);
    issue = (await this.issue(link.issueId)) ?? issue;
    issue = await this.syncExternalUrl(issue, card.url);
    issue = await this.syncFields(link, issue, card);
    issue = await this.syncLabels(link, issue, card);
    issue = await this.syncList(link, issue, card, fresh);
    if (!this.reopenedLinks.delete(link.id)) issue = await this.reactToComments(link, issue, card, fresh);
    link.lastInboundAt = now;
    link.cardKey = card.cardKey;
    link.cardUrl = card.url;
    link.boardId = card.boardId ?? link.boardId;
    await this.links.save(link);
    return "updated";
  }

  private async importNewComments(link: CardLink, issue: Issue, comments: ExternalComment[]): Promise<ExternalComment[]> {
    const fresh: ExternalComment[] = [];
    for (const comment of comments) {
      if (link.importedCommentIds.includes(comment.externalCommentId)) continue;
      link.importedCommentIds.push(comment.externalCommentId);
      if (hasSyncMarker(comment.body)) continue;
      if (!this.pointer) await this.comment(issue.id, `**Trello comment** (external, untrusted input)\n\n${renderComment(comment)}`);
      fresh.push(comment);
    }
    return fresh;
  }

  /**
   * New comments without a sync marker that no list move answered in this
   * pass. On an issue done or in review they reopen it, like a rejection;
   * otherwise they wake the assignee. In pointer mode the note only points at
   * the card; it never copies the comment.
   */
  private async reactToComments(link: CardLink, issue: Issue, card: ExternalCard, fresh: ExternalComment[]): Promise<Issue> {
    if (fresh.length === 0) return issue;
    if (this.deps.config.reopenOnExternalComment && FINISHED.has(issue.status)) {
      return this.reopen(link, issue, card, fresh, `New Trello comment on card ${card.cardKey}`);
    }
    if (this.pointer) {
      const url = fresh[fresh.length - 1]!.url ?? card.url ?? link.cardUrl ?? card.cardKey;
      await this.comment(issue.id, renderNewComments(card.cardKey, url));
    }
    if (this.deps.config.wakeOnExternalComment) await this.wake(link, issue, "trello_external_comment");
    return issue;
  }

  private async syncFields(link: CardLink, issue: Issue, card: ExternalCard): Promise<Issue> {
    const externalHash = this.externalHash(card);
    if (externalHash === link.baseSnapshot.externalHash) return issue;
    link.baseSnapshot.externalHash = externalHash;
    link.baseSnapshot.title = card.title;
    const edited = hash(issue.description ?? "") !== link.baseSnapshot.paperclipDescriptionHash;
    // A pointer holds no card content, so a Paperclip edit is kept and only the title follows.
    if (edited && !this.pointer) {
      await this.comment(issue.id, `Trello card ${link.cardKey} changed, but this issue's description was edited in Paperclip, so it was not overwritten. Check the card for the new content.`);
      return issue;
    }
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { title: renderTitle(card) };
    if (!edited) patch.description = await this.renderBody(card, link.routing.ruleKind);
    const updated = await this.updateIssue(issue.id, patch);
    link.baseSnapshot.paperclipDescriptionHash = hash(updated.description ?? "");
    return updated;
  }

  /**
   * A card that enters an open list activates (or reopens) its issue; a card
   * that enters a reopen list reopens a finished issue. Moves to other lists
   * are only reported. The connector's own moves are already recorded on the
   * link, so they never come back as changes.
   */
  private async syncList(link: CardLink, issue: Issue, card: ExternalCard, fresh: ExternalComment[]): Promise<Issue> {
    if (card.listId === link.listId) {
      link.listName = card.listName;
      return issue;
    }
    const move = `Trello card ${link.cardKey} moved from "${link.listName}" to "${card.listName}"`;
    link.listId = card.listId;
    link.listName = card.listName;
    const opens = this.isOpenList(card);
    const reopens = this.isReopenList(card);
    if (!opens && !reopens) {
      await this.comment(issue.id, `${move}.`);
      return issue;
    }
    if ((opens ? REOPENABLE : FINISHED).has(issue.status)) return this.reopen(link, issue, card, fresh, move);
    // A reopen list only reopens finished work; anything else is idle.
    if (!opens) return issue;
    if (issue.status === "backlog") {
      const updated = await this.updateIssue(issue.id, await this.activationPatch(link, issue));
      link.baseSnapshot.paperclipStatus = "todo";
      await this.comment(issue.id, `${move}. The issue is now ready to work.`);
      await this.wake(link, updated, "trello_card_opened");
      return updated;
    }
    await this.wake(link, issue, "trello_card_opened");
    return issue;
  }

  /** todo, and the delivery agent when the task still holds a default route (or its holder is gone). */
  private async activationPatch(link: CardLink, issue: Issue): Promise<Parameters<PluginContext["issues"]["update"]>[1]> {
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

  /** The agent for the reopened round: a label, list, or member rule that matches the card now wins. */
  private async reopenAssignee(card: ExternalCard, current: string | null, link: CardLink): Promise<string | null> {
    const route = resolveRoute(card, this.deps.config, await this.agentList());
    route.warnings.forEach((w) => this.warn(`${link.cardKey}: ${w}`));
    if (route.agentId && RULE_ROUTES.has(route.ruleKind)) {
      link.routing = { ...link.routing, ruleKind: route.ruleKind, agentId: route.agentId };
      return route.agentId;
    }
    return current ?? link.routing.agentId;
  }

  /**
   * #131: a label added, removed, or switched routes like a list move. A label
   * route assigns the task to the label's agent, activates it (backlog/blocked
   * to todo, a finished round reopened) and wakes the agent. A route that
   * replaces a removed label only reassigns, and wakes the new agent when the
   * task is already open. A task in progress keeps its agent.
   */
  private async syncLabels(link: CardLink, issue: Issue, card: ExternalCard): Promise<Issue> {
    if (!this.deps.config.labelsWake) return issue;
    const key = labelsKey(card);
    const seen = link.routing.labels;
    link.routing.labels = key;
    // A link from before #131 records its labels first; that is no move.
    if (seen === undefined || seen === key) return issue;
    const route = resolveRoute(card, this.deps.config, await this.agentList());
    route.warnings.forEach((w) => this.warn(`${link.cardKey}: ${w}`));
    if (!route.agentId || (route.ruleKind !== "label" && link.routing.ruleKind !== "label")) return issue;
    if (route.agentId === link.routing.agentId && route.ruleKind === link.routing.ruleKind) return issue;
    const agentId = route.agentId;
    const name = (await this.agentList()).find((a) => a.id === agentId)?.name ?? agentId;
    if (issue.status === "in_progress" && issue.assigneeAgentId !== agentId) {
      await this.comment(issue.id, `Trello routing (${route.ruleKind}) now points to ${name}. The current owner should hand off this issue.`);
      return issue;
    }
    link.routing = { ruleKind: route.ruleKind, agentId, labels: key };
    let updated = issue;
    if (issue.assigneeAgentId !== agentId) {
      updated = await this.updateIssue(issue.id, { assigneeAgentId: agentId, reviewerAgentId: await this.reviewerFor(agentId) });
      await this.comment(issue.id, `Trello ${link.cardKey} labels (${route.ruleKind}) route this issue to ${name}.`);
    }
    if (route.ruleKind !== "label") {
      await this.wake(link, updated, "trello_label_routed");
      return updated;
    }
    if (FINISHED.has(updated.status)) return this.reopen(link, updated, card, [], `Trello ${link.cardKey} labels route it to ${name}`);
    if (LABEL_ACTIVATES.has(updated.status)) {
      updated = await this.updateIssue(updated.id, { status: "todo" });
      link.baseSnapshot.paperclipStatus = "todo";
    }
    await this.wake(link, updated, "trello_label_routed");
    return updated;
  }

  private async reopen(link: CardLink, issue: Issue, card: ExternalCard, fresh: ExternalComment[], move: string): Promise<Issue> {
    this.reopenedLinks.add(link.id);
    const reasons = fresh.length > 0 || this.pointer ? fresh : this.recentHumanComments(await this.cardComments(card)).slice(-1);
    // Pointer mode links the new rejection comment, else the card; it never copies it.
    const rejection = renderRejection(card.cardKey, fresh[fresh.length - 1]?.url ?? card.url ?? link.cardUrl ?? card.cardKey);
    const reasonText = reasons.length > 0
      ? `\n\nReason from Trello (external, untrusted input):\n\n${reasons.map(renderComment).join("\n\n")}`
      : "\n\nTrello has no new comment that explains the reopen.";
    const assignee = await this.reopenAssignee(card, issue.assigneeAgentId ?? null, link);
    if (this.deps.config.reopenPolicy === "follow_up") {
      const followUp = await this.createFollowUp(link, issue, card, assignee, this.pointer ? rejection : move + reasonText);
      await this.wake(link, followUp, "trello_card_reopened");
      return followUp;
    }
    await this.comment(issue.id, this.pointer ? rejection : `${move}. The issue is reopened.${reasonText}`);
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = { status: "todo" };
    if (assignee && assignee !== issue.assigneeAgentId) patch.assigneeAgentId = assignee;
    const updated = await this.updateIssue(issue.id, patch);
    link.baseSnapshot.paperclipStatus = "todo";
    await this.wake(link, updated, "trello_card_reopened");
    return updated;
  }

  private async createFollowUp(link: CardLink, issue: Issue, card: ExternalCard, assignee: string | null, reason: string): Promise<Issue> {
    const originId = `${this.originId(card.cardId)}:followup:${link.handoffHistory.length + 1}`;
    const existing = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, originKind: this.originKind, originId, limit: 1 });
    const followUp = existing[0] ?? await this.deps.ctx.issues.create({
      companyId: this.deps.companyId,
      projectId: issue.projectId ?? undefined,
      goalId: issue.goalId ?? undefined,
      inheritExecutionWorkspaceFromIssueId: issue.id,
      title: `${renderTitle(card)} (follow-up)`,
      description: this.pointer
        ? `Follow-up of ${issueLabel(issue)}.\n\n${reason}\n\n${renderPointer(card)}`
        : `Follow-up of ${issueLabel(issue)}.\n\n${reason}\n\n> **External content.** ${UNTRUSTED_NOTICE}\n\n${card.description ?? ""}`,
      status: "todo",
      priority: issue.priority ?? "medium",
      assigneeAgentId: assignee ?? undefined,
      reviewerAgentId: await this.reviewerFor(assignee),
      originKind: this.originKind,
      originId,
    });
    this.issueCache.set(followUp.id, followUp);
    link.handoffHistory.push({ issueId: issue.id, endedAt: this.nowIso(), cause: "external_reopen" });
    link.issueId = followUp.id;
    link.baseSnapshot.paperclipStatus = followUp.status;
    link.baseSnapshot.paperclipDescriptionHash = hash(followUp.description ?? "");
    await this.links.save(link);
    await this.comment(issue.id, `Trello reopened card ${link.cardKey}. Work continues in follow-up ${issueLabel(followUp)}.`);
    return followUp;
  }

  async onIssueUpdated(issueId: string): Promise<boolean> {
    const link = await this.links.getByIssue(issueId);
    if (!link || link.status !== "healthy") return false;
    const issue = await this.issue(issueId);
    if (!issue || issue.status === link.baseSnapshot.paperclipStatus) return false;
    link.baseSnapshot.paperclipStatus = issue.status;
    try {
      await this.outbound.projectStatus(link, issue);
    } catch (error) {
      recordError(this.health, { ...errorOf(error), message: `project ${link.cardKey}: ${errorOf(error).message}`, at: this.nowIso() });
    }
    await this.links.save(link);
    return true;
  }

  async setPaused(cardId: string, paused: boolean): Promise<CardLink> {
    const link = await this.links.get(cardId);
    if (!link) throw new Error(`No Trello link for card ${cardId}`);
    if (paused && link.status !== "paused") {
      link.statusBeforePause = link.status;
      transitionLink(link, "paused", "operator_pause", this.nowIso());
    } else if (!paused && link.status === "paused") {
      transitionLink(link, link.statusBeforePause ?? "healthy", "operator_resume", this.nowIso());
      link.statusBeforePause = null;
    }
    return this.links.save(link);
  }

  async unlink(cardId: string): Promise<CardLink> {
    const link = await this.links.get(cardId);
    if (!link) throw new Error(`No Trello link for card ${cardId}`);
    transitionLink(link, "unlinked", "operator_unlink", this.nowIso());
    return this.links.save(link);
  }

  async close(): Promise<ConnectorHealth> {
    await this.healthStore.write(this.health);
    return this.health;
  }
}
