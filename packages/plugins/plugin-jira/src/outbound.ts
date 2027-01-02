import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { ADF_COMMENT_FORMAT, textToAdf } from "./adf.js";
import { normalizeName, outboundAllowed, type JiraConnectorConfig } from "./config.js";
import type { JiraClient, JiraTransition } from "./jira-client.js";
import type { LinkStore } from "./link-store.js";
import { syncMarker } from "./task-packet.js";
import type { ConnectorHealth, TaskLink } from "./types.js";

const RESULT_MAX_CHARS = 8000;
const MILESTONE_STATUSES = new Set(["in_progress", "in_review", "done", "blocked", "cancelled"]);

export interface OutboundDeps {
  ctx: Pick<PluginContext, "issues" | "agents" | "activity" | "logger">;
  companyId: string;
  config: JiraConnectorConfig;
  client: JiraClient;
  links: LinkStore;
  health: ConnectorHealth;
  instanceId: string;
  now: () => Date;
}

export function issueUrl(config: JiraConnectorConfig, issue: Pick<Issue, "id" | "identifier">): string | null {
  return config.paperclipBaseUrl ? `${config.paperclipBaseUrl}/issues/${issue.identifier ?? issue.id}` : null;
}

export function issueLabel(issue: Pick<Issue, "id" | "identifier">): string {
  return issue.identifier ?? issue.id;
}

export function footer(deps: Pick<OutboundDeps, "config" | "instanceId">, issue: Pick<Issue, "id" | "identifier">): string {
  const url = issueUrl(deps.config, issue);
  return `Paperclip issue ${issueLabel(issue)}${url ? `: ${url}` : ""}\n${syncMarker(deps.instanceId)}`;
}

export class OutboundEngine {
  constructor(private readonly deps: OutboundDeps) {}

  get enabled(): boolean {
    return outboundAllowed(this.deps.config);
  }

  private async audit(link: TaskLink, message: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.ctx.activity.log({
        companyId: this.deps.companyId,
        message,
        entityType: "issue",
        entityId: link.issueId,
        metadata: { connectorInstanceId: link.connectorInstanceId, providerKey: link.providerKey, linkId: link.id, externalKey: link.externalKey, ...metadata },
      });
    } catch (error) {
      this.deps.ctx.logger.warn("jira activity log failed", { error: String(error) });
    }
  }

  async postComment(link: TaskLink, effectKey: string, body: string, issue: Pick<Issue, "id" | "identifier">): Promise<boolean> {
    if (!this.enabled) return false;
    const key = `${link.id}:${effectKey}`;
    // #112: a rejection is recorded with the ADF format it was sent in, so it is
    // not retried every cycle, yet a later format fix posts the comment once more.
    const rejectedKey = `${key}#rejected@${ADF_COMMENT_FORMAT}`;
    if (link.outboundKeys.includes(key) || link.outboundKeys.includes(rejectedKey)) return false;
    const text = `${body}\n\n${footer(this.deps, issue)}`;
    let commentId: string;
    try {
      commentId = await this.deps.client.addComment(link.externalTaskId, textToAdf(text), "paperclip.sync", { idempotencyKey: key, instance: this.deps.instanceId });
    } catch (error) {
      // ControleOnline fork (#82): Jira refusing the comment (4xx: invalid
      // body, or the issue does not take comments) will not change on retry,
      // so it is a warning on that issue, not a sync failure; the comment is
      // marked rejected for this ADF format so it is not posted again every cycle.
      const status = (error as { status?: unknown })?.status;
      const category = (error as { category?: unknown })?.category;
      if (category !== "provider_status" || typeof status !== "number" || status < 400 || status >= 500) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const warning = `${link.externalKey}: write-back comment skipped: ${message}`;
      if (!this.deps.health.warnings.includes(warning)) this.deps.health.warnings.push(warning);
      this.deps.ctx.logger.warn("jira write-back comment rejected", { companyId: this.deps.companyId, externalKey: link.externalKey, effect: effectKey, error: message });
      link.outboundKeys.push(rejectedKey);
      return false;
    }
    link.outboundKeys.push(key);
    link.lastOutboundAt = this.deps.now().toISOString();
    await this.audit(link, `Posted Jira comment on ${link.externalKey}`, { idempotencyKey: key, externalCommentId: commentId });
    return true;
  }

  async postBacklink(link: TaskLink, issue: Pick<Issue, "id" | "identifier" | "title">): Promise<void> {
    if (!this.enabled || !this.deps.config.writeBack.postBacklink) return;
    const url = issueUrl(this.deps.config, issue);
    if (!url) {
      this.deps.health.warnings.push("postBacklink is on but paperclipBaseUrl is empty; backlink skipped");
      return;
    }
    const key = `${link.id}:backlink:${issue.id}`;
    if (link.outboundKeys.includes(key)) return;
    await this.deps.client.upsertRemoteLink(link.externalTaskId, { globalId: `paperclip:issue:${issue.id}`, url, title: `Paperclip ${issueLabel(issue)}` });
    link.outboundKeys.push(key);
    link.lastOutboundAt = this.deps.now().toISOString();
    await this.audit(link, `Set Paperclip backlink on ${link.externalKey}`, { idempotencyKey: key });
  }

  private resolveTransition(available: JiraTransition[], wanted: string): JiraTransition | null {
    const w = normalizeName(wanted);
    return available.find((t) => t.id === wanted)
      ?? available.find((t) => normalizeName(t.to?.name ?? "") === w || t.to?.id === wanted)
      ?? available.find((t) => normalizeName(t.name) === w)
      ?? null;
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

  /** The task's current Jira status when it is protected, read live (never from the cache). */
  private async currentProtectedStatus(link: TaskLink): Promise<string | null> {
    const protectedStatuses = this.deps.config.writeBack.protectedStatuses;
    if (protectedStatuses.length === 0) return null;
    const raw = await this.deps.client.getIssue(link.externalTaskId);
    const current = (raw?.fields?.status ?? null) as { id?: unknown; name?: unknown } | null;
    const name = typeof current?.name === "string" ? current.name : "";
    const id = typeof current?.id === "string" ? current.id : "";
    const hit = [name, id].filter(Boolean).some((key) => protectedStatuses.includes(normalizeName(key)));
    return hit ? name || id : null;
  }

  async projectStatus(link: TaskLink, issue: Issue): Promise<{ transitioned: string | null; commented: boolean }> {
    const result = { transitioned: null as string | null, commented: false };
    if (!this.enabled) return result;
    const status = issue.status;
    const wb = this.deps.config.writeBack;
    const effect = `status:${status}:${new Date(issue.updatedAt).toISOString()}`;
    if (link.outboundKeys.includes(`${link.id}:${effect}`)) return result;
    const mapping = wb.transitions.find((t) => t.paperclipStatus === status);
    const closureBlocked = status === "done" && !wb.allowPaperclipClosure;
    let note: string | null = null;
    if (wb.projectStatus && mapping && !closureBlocked) {
      const protectedStatus = await this.currentProtectedStatus(link);
      const available = protectedStatus ? [] : await this.deps.client.getTransitions(link.externalTaskId);
      const transition = protectedStatus ? null : this.resolveTransition(available, mapping.transition);
      if (protectedStatus) {
        this.deps.ctx.logger.warn("jira transition skipped: the task is in a protected status",
          { externalKey: link.externalKey, status: protectedStatus, paperclipStatus: status });
        await this.audit(link, `Left ${link.externalKey} in protected status ${protectedStatus}`,
          { idempotencyKey: `${link.id}:${effect}`, protectedStatus, skippedTransition: mapping.transition });
      } else if (transition) {
        await this.deps.client.transition(link.externalTaskId, transition.id);
        link.expectedExternalState = transition.to?.name ?? null;
        result.transitioned = transition.to?.name ?? transition.name;
        await this.audit(link, `Moved ${link.externalKey} with transition ${transition.name}`, { idempotencyKey: `${link.id}:${effect}`, transitionId: transition.id });
      } else {
        note = `The configured transition "${mapping.transition}" is not available from the current Jira status.`;
        this.deps.health.warnings.push(`transition ${mapping.transition} unavailable for ${link.externalKey}`);
      }
    } else if (closureBlocked && mapping) {
      note = "Paperclip marked the work done. Closing the Jira task is left to Jira users.";
    }
    const agent = await this.agentName(issue.assigneeAgentId);
    const lines: string[] = [];
    if ((status === "in_review" || status === "done") && wb.postResultComment) {
      lines.push(`${agent} via Paperclip: work is ${status === "done" ? "done" : "ready for review"}.`);
      const body = await this.latestResult(issue);
      if (body) lines.push("", "Result:", "", body);
    } else if (wb.postProgressComments && MILESTONE_STATUSES.has(status)) {
      const verb: Record<string, string> = {
        in_progress: "started work on this task",
        blocked: "is blocked on this task",
        cancelled: "cancelled the Paperclip issue",
        in_review: "requested review",
        done: "finished the Paperclip issue",
      };
      lines.push(`${agent} via Paperclip ${verb[status] ?? `moved the issue to ${status}`}.`);
    }
    if (note && lines.length === 0 && wb.postProgressComments) lines.push(`${agent} via Paperclip moved the issue to ${status}.`);
    if (note) lines.push("", note);
    if (lines.length > 0) {
      result.commented = await this.postComment(link, effect, lines.join("\n"), issue);
    } else {
      link.outboundKeys.push(`${link.id}:${effect}`);
    }
    return result;
  }
}
