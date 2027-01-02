import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { normalizeName, outboundAllowed, type GitHubConnectorConfig, type TransitionMappingEntry } from "./config.js";
import type { GitHubClient, ProjectMeta } from "./github-client.js";
import { gatesComplete, type ColumnVerdict } from "./board-machine.js";
import { designPolicyOf } from "./design.js";
import { stampHandOn } from "./human-ownership.js";
import { repositoryMatches } from "./routing.js";
import { syncMarker } from "./task-packet.js";
import type { ConnectorHealth, TaskLink } from "./types.js";

const RESULT_MAX_CHARS = 8000;
const MILESTONE_STATUSES = new Set(["in_progress", "in_review", "done", "blocked", "cancelled"]);
const RC_LABEL = /^rc\//i;
const PRODUCTION_LABEL = "agent:devops:production";
const HOMOLOGATION_COLUMN = "In Review";

export interface OutboundDeps {
  ctx: Pick<PluginContext, "issues" | "agents" | "activity" | "logger">;
  companyId: string;
  config: GitHubConnectorConfig;
  client: GitHubClient;
  health: ConnectorHealth;
  instanceId: string;
  now: () => Date;
  projectItemId: (link: TaskLink) => Promise<string | null>;
  /**
   * paperclip#348 cut-over: the column the board machine decides for this
   * card now that its task is `status`. Null = no opinion (shadow mode, no
   * fresh board read, card unknown): the configured transition applies.
   */
  boardColumn?: (link: TaskLink, issue: Issue, status: string) => ColumnVerdict | null;
  /** Records a column move the machine allowed, so the next decision sees it. */
  boardMoved?: (link: TaskLink, column: string) => void;
}

export function issueUrl(config: GitHubConnectorConfig, issue: Pick<Issue, "id" | "identifier">): string | null {
  return config.paperclipBaseUrl ? `${config.paperclipBaseUrl}/issues/${issue.identifier ?? issue.id}` : null;
}

export function issueLabel(issue: Pick<Issue, "id" | "identifier">): string {
  return issue.identifier ?? issue.id;
}

export function footer(deps: Pick<OutboundDeps, "config" | "instanceId">, issue: Pick<Issue, "id" | "identifier">): string {
  const url = issueUrl(deps.config, issue);
  return `<sub>Paperclip issue ${url ? `[${issueLabel(issue)}](${url})` : issueLabel(issue)}</sub>\n${syncMarker(deps.instanceId)}`;
}

export function neutralizeOutboundMentions(text: string): string {
  return text.replace(/(^|[^\w`])@(?=[\w-])/g, "$1@​");
}

export class OutboundEngine {
  private projectMeta: ProjectMeta | null = null;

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
      this.deps.ctx.logger.warn("github activity log failed", { error: String(error) });
    }
  }

  async postComment(link: TaskLink, effectKey: string, body: string, issue: Pick<Issue, "id" | "identifier">): Promise<boolean> {
    if (!this.enabled) return false;
    const key = `${link.id}:${effectKey}`;
    if (link.outboundKeys.includes(key)) return false;
    const text = `${neutralizeOutboundMentions(body)}\n\n${footer(this.deps, issue)}`;
    const commentId = await this.deps.client.addComment(link.repository, link.number, text);
    link.outboundKeys.push(key);
    link.lastOutboundAt = this.deps.now().toISOString();
    await this.audit(link, `Posted GitHub comment on ${link.externalKey}`, { idempotencyKey: key, externalCommentId: commentId });
    return true;
  }

  async postBacklink(link: TaskLink, issue: Pick<Issue, "id" | "identifier" | "title">): Promise<void> {
    if (!this.enabled || !this.deps.config.writeBack.postBacklink) return;
    const url = issueUrl(this.deps.config, issue);
    if (!url) {
      this.deps.health.warnings.push("postBacklink is on but paperclipBaseUrl is empty; backlink skipped");
      return;
    }
    await this.postComment(link, `backlink:${issue.id}`, `Tracked in Paperclip as [${issueLabel(issue)}](${url}).`, issue);
  }

  /** Human columns: no transition ever moves an issue out of them (#280). */
  private static readonly HUMAN_COLUMNS = new Set(["backlog", "blocked"]);

  /** True when moveColumn left the issue alone on purpose (not a failure). */
  private moveSkip(link: TaskLink, mapping: TransitionMappingEntry, machine = false, releaseBlocked = false): boolean {
    if (!mapping.column) return true;
    const current = normalizeName(link.baseSnapshot.stateName ?? "");
    // CON-1778: only releaseBlocked (a Blocked the App itself set, the task no
    // longer blocked) may leave Blocked; Backlog and person-set Blocked stay.
    if (releaseBlocked && current === "blocked") return normalizeName(mapping.column) === current;
    if (OutboundEngine.HUMAN_COLUMNS.has(current)) return true;
    // paperclip#348 R17: a parked in_review card leaves Working for Ready by
    // the board machine's decision; the write-back guards below (Working never
    // goes back to Ready) are for configured transitions only.
    if (machine) return normalizeName(mapping.column) === current;
    // abc#630 / owner rule: once Working, a card stays Working until In
    // Review, and In Review (put there by DevOps or a person) never goes back
    // to Ready/Working by write-back. No configured transition (fromColumns
    // included) can undo either, so a run ending (in_progress -> todo) no
    // longer bounces the card Working -> Ready.
    const targetName = normalizeName(mapping.column);
    if (current === "working" && targetName === "ready") return true;
    if (current === "in review" && (targetName === "ready" || targetName === "working")) return true;
    // #280: a hand-on/hand-off names the columns it may start from, so a
    // worker picking the task up again moves it back to Working from Deploy
    // HLG/Deploy, while In Review (human approval) stays untouched.
    if (mapping.fromColumns) return !mapping.fromColumns.some((c) => normalizeName(c) === current);
    // #171: without fromColumns a transition only moves forward along the
    // configured columns; a later or unnamed column stays where it is.
    const order = (this.deps.config.project?.columns ?? []).map((c) => normalizeName(c));
    const target = order.indexOf(normalizeName(mapping.column));
    const at = order.indexOf(current);
    return order.length > 0 && target >= 0 && (at < 0 || at >= target);
  }

  private async moveColumn(link: TaskLink, mapping: TransitionMappingEntry, machine = false, releaseBlocked = false): Promise<string | null> {
    const column = mapping.column!;
    const project = this.deps.config.project;
    if (!project) {
      this.deps.health.warnings.push(`transition column "${column}" needs project config`);
      return null;
    }
    if (this.moveSkip(link, mapping, machine, releaseBlocked)) return null;
    this.projectMeta ??= await this.deps.client.projectMeta(project);
    const option = this.projectMeta.options.find((o) => normalizeName(o.name) === normalizeName(column));
    if (!option) {
      this.deps.health.warnings.push(`project column "${column}" does not exist`);
      return null;
    }
    const itemId = await this.deps.projectItemId(link);
    if (!itemId) {
      this.deps.health.warnings.push(`${link.externalKey} is not in project ${project.owner}#${project.number}`);
      return null;
    }
    await this.deps.client.setProjectColumn(this.projectMeta, itemId, option.id);
    return option.name;
  }

  /**
   * paperclip#348 R17 sweep: moves a card to the column the board machine
   * decided on a full board read (parked in_review -> Ready), outside any
   * status event. Returns the column set, or null when nothing moved.
   */
  async machineMove(link: TaskLink, column: string, releaseBlocked = false): Promise<string | null> {
    if (!this.enabled || !this.deps.config.writeBack.projectStatus) return null;
    const mapping: TransitionMappingEntry = { paperclipStatus: "in_review", addLabels: [], removeLabels: [], column, onlyAgents: [], excludeAgents: [], requireLabels: [], fromColumns: null };
    const from = link.baseSnapshot.stateName ?? null;
    const moved = await this.moveColumn(link, mapping, true, releaseBlocked);
    if (moved) {
      await this.warnDoneWithoutInReview(link, from, moved, async () => "board-machine");
      this.deps.boardMoved?.(link, moved);
      link.expectedExternalState = moved;
      stampHandOn(link, moved);
    }
    return moved;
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

  /** Governance / internal software repositories publish straight to production (agents-brain-community#592). */
  private isGovernance(repository: string): boolean {
    return (this.deps.config.backlogPromotion?.firstRepositories ?? []).some((g) => repositoryMatches(g, repository));
  }

  /**
   * Where a task that just became done waits, read from the open GitHub issue:
   * - "frozenRc": rc/* label and no production label (paperclip#348);
   * - "awaitingPublication" (paperclip#442): a product repository with every
   *   gate accepted and no production label yet. DevOps marks the task done
   *   before it labels rc/* + production (TeamPass#3: done at 12:37:59Z, labels
   *   at 12:38:13Z), so neither #356 nor #429/#431 saw an RC and the configured
   *   done -> Done skipped In Review;
   * - null: anything else (closed, published, gates incomplete, governance).
   */
  private async publicationWait(link: TaskLink): Promise<"frozenRc" | "awaitingPublication" | null> {
    try {
      const raw = await this.deps.client.getIssue(link.repository, link.number);
      if (!raw || raw.state !== "open") return null;
      const labels = (raw.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean);
      if (labels.some((l) => normalizeName(l) === normalizeName(PRODUCTION_LABEL))) return null;
      if (labels.some((l) => RC_LABEL.test(l))) return "frozenRc";
      if (!this.isGovernance(link.repository) && gatesComplete(labels, designPolicyOf(this.deps.config))) return "awaitingPublication";
      return null;
    } catch {
      return null;
    }
  }

  /**
   * paperclip#442 rule 2: a product card that reaches Done straight from
   * Ready/Working never went through In Review (owner homologation). The move
   * still happens (production already landed, R12), but the health names the
   * issue and the actor so the Manager picks it up at once. Health warnings are
   * reset on every engine open, so the same record also goes to the log and to
   * the issue activity, which persist.
   */
  private async warnDoneWithoutInReview(link: TaskLink, from: string | null, moved: string, actor: () => Promise<string>): Promise<void> {
    if (normalizeName(moved) !== "done" || this.isGovernance(link.repository)) return;
    const was = normalizeName(from ?? "");
    if (was !== "working" && was !== "ready") return;
    const by = await actor();
    const message = `done_without_in_review: ${link.externalKey} ${from} -> ${moved} by ${by}`;
    this.deps.health.warnings.push(message);
    this.deps.ctx.logger.warn("[plugin] done_without_in_review", { companyId: this.deps.companyId, externalKey: link.externalKey, from, column: moved, actor: by });
    await this.audit(link, message, { warning: "done_without_in_review", from, column: moved, actor: by });
  }

  async projectStatus(link: TaskLink, issue: Issue): Promise<{ transitioned: string | null; commented: boolean }> {
    const result = { transitioned: null as string | null, commented: false };
    if (!this.enabled) return result;
    const status = issue.status;
    const wb = this.deps.config.writeBack;
    const effect = `status:${status}:${new Date(issue.updatedAt).toISOString()}`;
    if (link.outboundKeys.includes(`${link.id}:${effect}`)) return result;
    let mapping = wb.transitions.find((t) => t.paperclipStatus === status);
    let machineMove = false;
    // paperclip#348 R17: a task parked in_review on its own stage (future
    // monitor, no run) leaves Working whatever in_review maps to: the machine
    // decides it, so a parked card never holds a Working slot on GitHub.
    const parkedOut = wb.projectStatus && status === "in_review" ? this.deps.boardColumn?.(link, issue, status) ?? null : null;
    if (parkedOut?.transition === "parkedToReady" && parkedOut.column) {
      mapping = { paperclipStatus: status, addLabels: [], removeLabels: [], column: parkedOut.column, onlyAgents: [], excludeAgents: [], requireLabels: [], fromColumns: null };
      machineMove = true;
    } else if (mapping && (mapping.onlyAgents.length > 0 || mapping.excludeAgents.length > 0)) {
      // #280: hand-on is for workers, hand-off to In Review/Done is DevOps.
      const agent = issue.assigneeAgentId
        ? await this.deps.ctx.agents.get(issue.assigneeAgentId, this.deps.companyId).catch(() => null)
        : null;
      const names = [issue.assigneeAgentId ?? "", agent?.name ?? "", agent?.urlKey ?? ""].map(normalizeName);
      const matches = (list: string[]) => list.some((n) => names.includes(normalizeName(n)));
      if ((mapping.onlyAgents.length > 0 && !matches(mapping.onlyAgents)) || matches(mapping.excludeAgents)) {
        link.outboundKeys.push(`${link.id}:${effect}`);
        return result;
      }
    }
    if (mapping && mapping.requireLabels.length > 0) {
      // Hand-off only with the delivery gates on the issue (#280): labels and
      // column move together, or neither does.
      const raw = await this.deps.client.getIssue(link.repository, link.number).catch(() => null);
      const labels = new Set((raw?.labels ?? []).map((l) => normalizeName(typeof l === "string" ? l : l.name ?? "")));
      if (!mapping.requireLabels.every((l) => labels.has(l))) return result;
    }
    // paperclip#348: DevOps finishing homologation marks the task done while
    // the GitHub issue waits in a frozen RC (open, rc/* label, not yet
    // agent:devops:production). That is In Review (owner homologation), never
    // Done/closed: projecting Done hid every homologated RC from the owner.
    const wait = status === "done" && wb.projectStatus ? await this.publicationWait(link) : null;
    const homologation = wait !== null;
    if (homologation && mapping) mapping = { ...mapping, column: HOMOLOGATION_COLUMN };
    // paperclip#348 cut-over: the board machine is the authority for the
    // column. A configured move the machine does not decide is redirected to
    // the machine's column, or dropped when the card stays where it is (e.g.
    // Done while the issue is open and not in production, R07/R12).
    let machineHeld = false;
    if (wb.projectStatus && mapping?.column) {
      const verdict = this.deps.boardColumn?.(link, issue, status) ?? null;
      const current = normalizeName(link.baseSnapshot.stateName ?? "");
      if (verdict && verdict.column !== normalizeName(mapping.column)) {
        machineHeld = true;
        const target = verdict.column && verdict.column !== current ? verdict.column : null;
        this.deps.ctx.logger.info("[plugin] board-machine decides column", {
          externalKey: link.externalKey, status, configured: mapping.column, machine: verdict.column, transition: verdict.transition, ruleIds: verdict.ruleIds,
        });
        // The machine's own move carries no fromColumns guard: it already
        // applied R05/R10 (Working stays, human columns untouched).
        mapping = { ...mapping, column: target, fromColumns: null };
        // Only R17 bypasses the Working -> Ready guard (machineMove above).
      }
    }
    const closureBlocked = status === "done" && !wb.allowPaperclipClosure && !homologation;
    let note: string | null = null;
    if (wb.projectStatus && mapping) {
      if (mapping.addLabels.length > 0) await this.deps.client.addLabels(link.repository, link.number, mapping.addLabels);
      for (const label of mapping.removeLabels) await this.deps.client.removeLabel(link.repository, link.number, label);
      if (mapping.column) {
        const from = link.baseSnapshot.stateName ?? null;
        const moved = await this.moveColumn(link, mapping, machineMove);
        if (moved) await this.warnDoneWithoutInReview(link, from, moved, () => this.agentName(issue.assigneeAgentId));
        this.deps.ctx.logger.info("github hand-on/hand-off", {
          externalKey: link.externalKey, status, column: mapping.column, from: link.baseSnapshot.stateName, moved,
        });
        if (moved) {
          this.deps.boardMoved?.(link, moved);
          link.expectedExternalState = moved;
          stampHandOn(link, moved);
          result.transitioned = moved;
        } else if (!this.moveSkip(link, mapping, machineMove)) {
          note = `The configured project column "${mapping.column}" could not be set.`;
        }
      }
      await this.audit(link, `Projected Paperclip status ${status} to ${link.externalKey}`, {
        idempotencyKey: `${link.id}:${effect}`, addLabels: mapping.addLabels, removeLabels: mapping.removeLabels, column: result.transitioned,
      });
    }
    if (wait === "awaitingPublication") {
      note = "Paperclip marked the work done with every gate accepted and no production yet: it waits in In Review for homologation.";
    } else if (homologation) {
      note = "Paperclip marked the work done and the issue is in a frozen RC: it waits in In Review for homologation.";
    } else if (status === "done" && wb.projectStatus && wb.allowPaperclipClosure && !machineHeld) {
      await this.deps.client.closeIssue(link.repository, link.number);
      link.expectedExternalState = "closed";
      result.transitioned ??= "closed";
    } else if (closureBlocked) {
      note = "Paperclip marked the work done. Closing the GitHub issue is left to GitHub users.";
    }
    const agent = await this.agentName(issue.assigneeAgentId);
    const lines: string[] = [];
    if ((status === "in_review" || status === "done") && wb.postResultComment) {
      lines.push(`${agent} via Paperclip: work is ${status === "done" ? "done" : "ready for review"}.`);
      const body = await this.latestResult(issue);
      if (body) lines.push("", "Result:", "", body);
    } else if (wb.postProgressComments && MILESTONE_STATUSES.has(status)) {
      const verb: Record<string, string> = {
        in_progress: "started work on this issue",
        blocked: "is blocked on this issue",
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
