import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { outboundAllowed, type TrelloConnectorConfig } from "./config.js";
import type { ListIndex } from "./normalize.js";
import { syncMarker } from "./task-packet.js";
import type { TrelloClient } from "./trello-client.js";
import type { CardLink, ConnectorHealth } from "./types.js";

const RESULT_MAX_CHARS = 8000;
const MILESTONE_STATUSES = new Set(["in_progress", "in_review", "done", "blocked", "cancelled"]);

export interface OutboundDeps {
  ctx: Pick<PluginContext, "issues" | "agents" | "activity" | "logger">;
  companyId: string;
  config: TrelloConnectorConfig;
  client: TrelloClient;
  health: ConnectorHealth;
  instanceId: string;
  lists: () => Promise<ListIndex>;
  now: () => Date;
}

export function issueUrl(config: TrelloConnectorConfig, issue: Pick<Issue, "id" | "identifier">): string | null {
  return config.paperclipBaseUrl ? `${config.paperclipBaseUrl}/issues/${issue.identifier ?? issue.id}` : null;
}

export function issueLabel(issue: Pick<Issue, "id" | "identifier">): string {
  return issue.identifier ?? issue.id;
}

export class OutboundEngine {
  constructor(private readonly deps: OutboundDeps) {}

  get enabled(): boolean {
    return outboundAllowed(this.deps.config);
  }

  private footer(issue: Pick<Issue, "id" | "identifier">): string {
    const url = issueUrl(this.deps.config, issue);
    return `Paperclip issue ${issueLabel(issue)}${url ? `: ${url}` : ""}\n${syncMarker(this.deps.instanceId)}`;
  }

  private async audit(link: CardLink, message: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.ctx.activity.log({
        companyId: this.deps.companyId,
        message,
        entityType: "issue",
        entityId: link.issueId,
        metadata: { connectorInstanceId: link.connectorInstanceId, providerKey: link.providerKey, linkId: link.id, cardKey: link.cardKey, ...metadata },
      });
    } catch (error) {
      this.deps.ctx.logger.warn("trello activity log failed", { error: String(error) });
    }
  }

  async postComment(link: CardLink, effectKey: string, body: string, issue: Pick<Issue, "id" | "identifier">): Promise<boolean> {
    if (!this.enabled) return false;
    const key = `${link.id}:${effectKey}`;
    if (link.outboundKeys.includes(key)) return false;
    const commentId = await this.deps.client.addComment(link.cardId, `${body}\n\n${this.footer(issue)}`);
    link.outboundKeys.push(key);
    // The connector's own comment must never come back as an external comment.
    if (commentId) link.importedCommentIds.push(commentId);
    link.lastOutboundAt = this.deps.now().toISOString();
    await this.audit(link, `Posted Trello comment on ${link.cardKey}`, { idempotencyKey: key, externalCommentId: commentId });
    return true;
  }

  async postBacklink(link: CardLink, issue: Pick<Issue, "id" | "identifier">): Promise<void> {
    if (!this.enabled || !this.deps.config.writeBack.postBacklink) return;
    const url = issueUrl(this.deps.config, issue);
    if (!url) {
      this.deps.health.warnings.push("postBacklink is on but paperclipBaseUrl is empty; backlink skipped");
      return;
    }
    const key = `${link.id}:backlink:${issue.id}`;
    if (link.outboundKeys.includes(key)) return;
    await this.deps.client.addLinkAttachment(link.cardId, url, `Paperclip ${issueLabel(issue)}`);
    link.outboundKeys.push(key);
    link.lastOutboundAt = this.deps.now().toISOString();
    await this.audit(link, `Attached Paperclip backlink to ${link.cardKey}`, { idempotencyKey: key });
  }

  private async agentName(agentId: string | null): Promise<string> {
    if (!agentId) return "Paperclip";
    try {
      const agent = await this.deps.ctx.agents.get(agentId, this.deps.companyId);
      return agent?.name ?? "Paperclip agent";
    } catch {
      return "Paperclip agent";
    }
  }

  private async latestResult(issue: Issue): Promise<string | null> {
    try {
      const comments = await this.deps.ctx.issues.listComments(issue.id, this.deps.companyId);
      const byAssignee = comments.filter((c) => c.authorAgentId && c.authorAgentId === issue.assigneeAgentId);
      const pool = byAssignee.length > 0 ? byAssignee : comments.filter((c) => c.authorType === "agent");
      const last = pool[pool.length - 1];
      if (!last?.body) return null;
      return last.body.length > RESULT_MAX_CHARS ? `${last.body.slice(0, RESULT_MAX_CHARS)}\n\n[truncated]` : last.body;
    } catch {
      return null;
    }
  }

  /**
   * Projects a Paperclip status change onto the card: moves it to the mapped
   * list and posts a progress or result comment. The link remembers the target
   * list, so the next poll does not read the move as a human one.
   */
  async projectStatus(link: CardLink, issue: Issue): Promise<{ moved: string | null; commented: boolean }> {
    const result = { moved: null as string | null, commented: false };
    if (!this.enabled) return result;
    const status = issue.status;
    const wb = this.deps.config.writeBack;
    const effect = `status:${status}:${new Date(issue.updatedAt).toISOString()}`;
    if (link.outboundKeys.includes(`${link.id}:${effect}`)) return result;
    const mapping = wb.lists.find((m) => m.paperclipStatus === status);
    let note: string | null = null;
    if (wb.moveCards && mapping) {
      const target = (await this.deps.lists()).resolve(mapping.list);
      if (!target || target.closed) {
        note = `The configured list "${mapping.list}" does not exist on the board.`;
        this.deps.health.warnings.push(`list "${mapping.list}" not found on the board`);
      } else if (target.id !== link.listId) {
        await this.deps.client.moveCard(link.cardId, target.id);
        link.listId = target.id;
        link.listName = target.name;
        result.moved = target.name;
        link.lastOutboundAt = this.deps.now().toISOString();
        await this.audit(link, `Moved ${link.cardKey} to list ${target.name}`, { idempotencyKey: `${link.id}:${effect}`, listId: target.id });
      }
    }
    const agent = await this.agentName(issue.assigneeAgentId);
    const lines: string[] = [];
    if ((status === "in_review" || status === "done") && wb.postResultComment) {
      lines.push(`${agent} via Paperclip: work is ${status === "done" ? "done" : "ready for review"}.`);
      const body = await this.latestResult(issue);
      if (body) lines.push("", "Result:", "", body);
    } else if (wb.postProgressComments && MILESTONE_STATUSES.has(status)) {
      const verb: Record<string, string> = {
        in_progress: "started work on this card",
        blocked: "is blocked on this card",
        cancelled: "cancelled the Paperclip issue",
      };
      lines.push(`${agent} via Paperclip ${verb[status] ?? `moved the issue to ${status}`}.`);
    }
    if (note) lines.push("", note);
    if (lines.length > 0) {
      result.commented = await this.postComment(link, effect, lines.join("\n"), issue);
    } else {
      link.outboundKeys.push(`${link.id}:${effect}`);
    }
    return result;
  }
}
