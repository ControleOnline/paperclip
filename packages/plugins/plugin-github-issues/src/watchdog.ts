import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { outboundAllowed, type GitHubConnectorConfig } from "./config.js";
import type { TaskLink } from "./types.js";

/**
 * ControleOnline fork (#198): queue watchdog. After each scheduled poll it
 * checks, by rule and without AI, whether the queue stopped moving or the
 * orchestrator and GitHub disagree about a task, and tells the board:
 *
 * - stale_todo: a todo task with no assignee for more than staleTodoHours;
 * - idle_queue: no agent ran for more than idleQueueHours while tasks wait in
 *   todo, in progress, blocked or in review;
 * - status_drift: a linked task whose status never reached GitHub, whose
 *   write-back failed, or whose GitHub issue is closed while the task is open.
 *
 * Each kind keeps one alert task assigned to the board user (alertUserId),
 * so it shows in that person's inbox: it is created or reopened while the
 * condition lasts and marked done when it clears. Without alertUserId the
 * alert stays in the connector health warnings.
 */
export interface WatchdogConfig {
  enabled: boolean;
  /** Hours a todo task may stay without an assignee. 0 = check off. */
  staleTodoHours: number;
  /** Hours without any agent run while the queue is not empty. 0 = check off. */
  idleQueueHours: number;
  /** off, alert only, or fix what the connector can fix and alert the rest. */
  statusDrift: "off" | "alert" | "fix";
  /** Board user whose inbox receives the alert tasks. */
  alertUserId: string | null;
}

export type AlertKind = "stale_todo" | "idle_queue" | "status_drift";

export interface WatchdogDeps {
  ctx: PluginContext;
  pluginId: string;
  companyId: string;
  config: GitHubConnectorConfig;
  now: () => Date;
  /** The linked tasks of this connector instance. */
  links: () => Promise<TaskLink[]>;
  /** One linked task, read fresh. */
  link: (externalTaskId: string) => Promise<TaskLink | null>;
  /** Projects the current orchestrator status to GitHub (missed event). */
  projectStatus: (issueId: string) => Promise<unknown>;
  /** Reads the GitHub issue back and applies it (missed inbound change). */
  refreshLink: (link: TaskLink) => Promise<void>;
  warn: (message: string) => void;
}

export interface WatchdogResult {
  staleTodo: string[];
  idleQueue: { waiting: number; lastRunAt: string | null } | null;
  drift: Array<{ key: string; kind: DriftKind; fixed: boolean }>;
  alerts: Partial<Record<AlertKind, "opened" | "updated" | "resolved" | "unchanged">>;
}

export type DriftKind = "status_not_projected" | "write_back_failed" | "closed_in_github";

const QUEUE_STATUSES = ["todo", "in_progress", "blocked", "in_review"] as const;
const FINISHED = new Set(["done", "cancelled"]);
const MAX_LISTED = 20;
const PAGE = 500;
const STATE_NAMESPACE = "github-issues";
const HOUR_MS = 3_600_000;

const TITLES: Record<AlertKind, string> = {
  stale_todo: "[Alerta] Tasks em todo sem responsável",
  idle_queue: "[Alerta] Fila parada: nenhum agente rodou",
  status_drift: "[Alerta] Status divergente entre o orquestrador e o GitHub",
};

export const WATCHDOG_DEFAULTS: WatchdogConfig = {
  enabled: true,
  staleTodoHours: 4,
  idleQueueHours: 2,
  statusDrift: "fix",
  alertUserId: null,
};

export function parseWatchdog(value: unknown): WatchdogConfig {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const hours = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, 24 * 30) : fallback);
  const user = typeof raw.alertUserId === "string" ? raw.alertUserId.trim() : "";
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : WATCHDOG_DEFAULTS.enabled,
    staleTodoHours: hours(raw.staleTodoHours, WATCHDOG_DEFAULTS.staleTodoHours),
    idleQueueHours: hours(raw.idleQueueHours, WATCHDOG_DEFAULTS.idleQueueHours),
    statusDrift: raw.statusDrift === "off" || raw.statusDrift === "alert" || raw.statusDrift === "fix" ? raw.statusDrift : WATCHDOG_DEFAULTS.statusDrift,
    alertUserId: user.length > 0 ? user : null,
  };
}

function time(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function label(issue: Pick<Issue, "identifier" | "id" | "title">): string {
  return `${issue.identifier ?? issue.id} ${issue.title}`;
}

function listed(lines: string[]): string {
  const shown = lines.slice(0, MAX_LISTED).map((l) => `- ${l}`);
  if (lines.length > MAX_LISTED) shown.push(`- … e mais ${lines.length - MAX_LISTED}`);
  return shown.join("\n");
}

export class Watchdog {
  private readonly cfg: WatchdogConfig;

  constructor(private readonly deps: WatchdogDeps) {
    this.cfg = deps.config.watchdog ?? WATCHDOG_DEFAULTS;
  }

  private get alertOriginKind(): `plugin:${string}` {
    return `plugin:${this.deps.pluginId}:watchdog`;
  }

  private async listAll(input: Omit<Parameters<PluginContext["issues"]["list"]>[0], "companyId" | "limit" | "offset">): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.deps.ctx.issues.list({ companyId: this.deps.companyId, ...input, limit: PAGE, offset });
      out.push(...page);
      if (page.length < PAGE) return out;
    }
  }

  private isAlert(issue: Issue): boolean {
    return issue.originKind === this.alertOriginKind;
  }

  async run(): Promise<WatchdogResult> {
    const result: WatchdogResult = { staleTodo: [], idleQueue: null, drift: [], alerts: {} };
    if (!this.cfg.enabled) return result;
    const nowMs = this.deps.now().getTime();
    const queue = new Map<string, Issue[]>();
    for (const status of QUEUE_STATUSES) queue.set(status, (await this.listAll({ status })).filter((i) => !this.isAlert(i)));

    if (this.cfg.staleTodoHours > 0) {
      const limit = this.cfg.staleTodoHours * HOUR_MS;
      const stale = (queue.get("todo") ?? []).filter((i) => {
        if (i.assigneeAgentId || i.assigneeUserId) return false;
        const since = time(i.updatedAt) ?? time(i.createdAt);
        return since !== null && nowMs - since >= limit;
      });
      result.staleTodo = stale.map(label);
      result.alerts.stale_todo = await this.alert("stale_todo", stale.length > 0, () =>
        `${stale.length} task(s) em \`todo\` sem responsável há mais de ${this.cfg.staleTodoHours} h. Nenhum agente vai pegá-las.\n\n${listed(result.staleTodo)}`);
    }

    if (this.cfg.idleQueueHours > 0) {
      const waiting = [...queue.values()].reduce((n, list) => n + list.length, 0);
      const agents = await this.deps.ctx.agents.list({ companyId: this.deps.companyId, limit: 500 });
      const lastRun = agents.reduce<number | null>((max, a) => {
        const t = time((a as { lastHeartbeatAt?: Date | string | null }).lastHeartbeatAt);
        return t !== null && (max === null || t > max) ? t : max;
      }, null);
      const idle = waiting > 0 && (lastRun === null || nowMs - lastRun >= this.cfg.idleQueueHours * HOUR_MS);
      if (idle) result.idleQueue = { waiting, lastRunAt: lastRun === null ? null : new Date(lastRun).toISOString() };
      const counts = QUEUE_STATUSES.map((s) => `\`${s}\` ${queue.get(s)?.length ?? 0}`).join(", ");
      result.alerts.idle_queue = await this.alert("idle_queue", idle, () =>
        `Nenhum agente rodou há mais de ${this.cfg.idleQueueHours} h (último run: ${result.idleQueue?.lastRunAt ?? "nunca"}) e a fila tem ${waiting} task(s): ${counts}.`);
    }

    if (this.cfg.statusDrift !== "off") {
      result.drift = await this.checkDrift();
      const open = result.drift.filter((d) => !d.fixed);
      const reasons: Record<DriftKind, string> = {
        status_not_projected: "status do orquestrador não chegou ao GitHub",
        write_back_failed: "a escrita no GitHub falhou",
        closed_in_github: "fechada no GitHub e aberta no orquestrador",
      };
      result.alerts.status_drift = await this.alert("status_drift", open.length > 0, () =>
        `${open.length} task(s) com status divergente entre o orquestrador e o GitHub.\n\n${listed(open.map((d) => `${d.key}: ${reasons[d.kind]}`))}`);
    }
    return result;
  }

  private async checkDrift(): Promise<WatchdogResult["drift"]> {
    const issues = new Map((await this.listAll({ originKind: `plugin:${this.deps.pluginId}:github-issue` })).map((i) => [i.id, i]));
    const fix = this.cfg.statusDrift === "fix";
    const projects = outboundAllowed(this.deps.config) && this.deps.config.writeBack.projectStatus;
    const drift: WatchdogResult["drift"] = [];
    for (const link of await this.deps.links()) {
      if (link.status === "unlinked" || link.status === "paused") continue;
      const issue = issues.get(link.issueId) ?? (await this.deps.ctx.issues.get(link.issueId, this.deps.companyId));
      if (!issue) continue;
      const key = link.externalKey ?? `${link.repository}#${link.number}`;
      let kind: DriftKind | null = null;
      if (link.status === "error") kind = "write_back_failed";
      else if (projects && issue.status !== link.baseSnapshot.paperclipStatus) kind = "status_not_projected";
      else if (link.baseSnapshot.stateCategory === "terminal" && !FINISHED.has(issue.status)) kind = "closed_in_github";
      if (!kind) continue;
      let fixed = false;
      if (fix) {
        try {
          // A missed outbound event is projected again; a missed inbound change
          // (or a failed write) is read back from GitHub and applied.
          if (kind === "status_not_projected") await this.deps.projectStatus(issue.id);
          else await this.deps.refreshLink(link);
          fixed = await this.settled(link, issue.id);
        } catch (error) {
          this.deps.warn(`watchdog: could not fix ${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      drift.push({ key, kind, fixed });
    }
    return drift;
  }

  /** True when the link and the task agree again after a fix. */
  private async settled(before: TaskLink, issueId: string): Promise<boolean> {
    const link = await this.deps.link(before.externalTaskId);
    const issue = await this.deps.ctx.issues.get(issueId, this.deps.companyId);
    if (!link || !issue) return true;
    if (link.status === "error") return false;
    if (link.baseSnapshot.paperclipStatus !== issue.status) return false;
    return !(link.baseSnapshot.stateCategory === "terminal" && !FINISHED.has(issue.status));
  }

  private async alert(kind: AlertKind, active: boolean, body: () => string): Promise<"opened" | "updated" | "resolved" | "unchanged"> {
    const { ctx, companyId } = this.deps;
    const stateKey = `watchdog:${kind}`;
    const scope = { scopeKind: "company" as const, scopeId: companyId, namespace: STATE_NAMESPACE, stateKey };
    const storedId = await ctx.state.get(scope);
    const existing = typeof storedId === "string" ? await ctx.issues.get(storedId, companyId) : null;
    if (!active) {
      if (!existing || FINISHED.has(existing.status)) return "unchanged";
      await ctx.issues.update(existing.id, { status: "done" }, companyId);
      await ctx.issues.createComment(existing.id, `Resolvido automaticamente em ${this.deps.now().toISOString()}: a condição não se repete na última verificação.`, companyId);
      return "resolved";
    }
    const description = `${body()}\n\nAberta pelo conector GitHub Issues (#198). Esta task fecha sozinha quando a condição some.`;
    this.deps.warn(`watchdog ${kind}: ${description.split("\n")[0]}`);
    const userId = this.cfg.alertUserId;
    if (!userId) return "unchanged";
    if (existing) {
      const reopen = FINISHED.has(existing.status);
      if (!reopen && existing.description === description) return "unchanged";
      await ctx.issues.update(existing.id, { description, ...(reopen ? { status: "todo" as const, assigneeUserId: userId } : {}) }, companyId);
      return reopen ? "opened" : "updated";
    }
    const created = await ctx.issues.create({
      companyId,
      title: TITLES[kind],
      description,
      status: "todo",
      priority: "high",
      assigneeUserId: userId,
      originKind: this.alertOriginKind,
      originId: kind,
    });
    await ctx.state.set(scope, created.id);
    return "opened";
  }
}
