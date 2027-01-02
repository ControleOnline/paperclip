import type { PluginContext } from "@paperclipai/plugin-sdk";
import { normalizeName, optStr, outboundAllowed, strings, type GitHubConnectorConfig } from "./config.js";
import type { GitHubClient, ProjectItemState, ProjectMeta } from "./github-client.js";
import { issueFamily, projectIssues, projectItemCount, type ProjectIssueItem, type ProjectRef } from "./project-queries.js";
import { repositoryMatches, type RoutableAgent } from "./routing.js";

/**
 * ControleOnline fork (#262): when the watched project columns (Ready and
 * Working; In Review and Deploy left the rule on 19/12) are empty and no agent
 * is running, the connector moves one package from the backlog column to the
 * queue column. A package is a GitHub sub-issue tree: the parent issue and all
 * its sub-issues, of any size. The first repositories (governance and internal
 * tools) go first, then admission.priority, then the oldest issue. Only the
 * connector does this.
 */
export interface BacklogPromotionConfig {
  enabled: boolean;
  /** Column the package leaves. Normalized name. */
  fromStatus: string;
  /** Column the package enters. Normalized name. */
  toStatus: string;
  /** Columns that must all be empty. Normalized names. */
  watchStatuses: string[];
  /** owner/name repositories (wildcards allowed) promoted first, in order. */
  firstRepositories: string[];
  /**
   * paperclip#385: an agent-created sub-issue left in the backlog column under
   * a parent already admitted joins its package in the queue column, without
   * waiting for an idle board. Default on; rule in package-completion.ts.
   */
  completeAdmitted: boolean;
}

export function parseBacklogPromotion(value: unknown, owner: string): BacklogPromotionConfig {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const watch = strings(raw.watchStatuses).map(normalizeName);
  return {
    enabled: raw.enabled === true,
    fromStatus: normalizeName(optStr(raw.fromStatus) ?? "Backlog"),
    toStatus: normalizeName(optStr(raw.toStatus) ?? "Ready"),
    watchStatuses: watch.length > 0 ? watch : ["ready", "working"],
    firstRepositories: strings(raw.firstRepositories).map((r) => (r.includes("/") ? r : `${owner}/${r}`)),
    completeAdmitted: raw.completeAdmitted !== false,
  };
}

/**
 * paperclip#435: promotion reads the whole board over REST (~25 core requests
 * on a 2,400-card board). A webhook used to run it on every delivery (50-95/h);
 * now only events that can free a watched column (a card moved, an issue
 * closed or relabelled) run it, at most once per interval per company. The
 * scheduled sync still runs it every pass.
 */
export const WEBHOOK_PROMOTION_INTERVAL_MS = 5 * 60_000;
const PROMOTING_EVENTS = new Set(["projects_v2_item", "issues"]);

export class WebhookPromotionGate {
  private readonly last = new Map<string, number>();

  constructor(private readonly nowMs: () => number, private readonly intervalMs = WEBHOOK_PROMOTION_INTERVAL_MS) {}

  allow(companyId: string, eventType: string | null): boolean {
    if (!eventType || !PROMOTING_EVENTS.has(eventType)) return false;
    const at = this.nowMs();
    const previous = this.last.get(companyId);
    if (previous !== undefined && at - previous < this.intervalMs) return false;
    this.last.set(companyId, at);
    return true;
  }
}

/** What the sync engine lends the promotion: its caches, scope and outbound guard. */
export interface PromotionHost {
  config: GitHubConnectorConfig;
  client: GitHubClient;
  logger: PluginContext["logger"];
  companyId: string;
  now(): string;
  warn(message: string): void;
  agents(): Promise<RoutableAgent[]>;
  projectMeta(project: ProjectRef): Promise<ProjectMeta>;
  remember(nodeId: string, state: ProjectItemState): void;
  inScope(repository: string): boolean;
  outbound(fn: () => Promise<unknown>): Promise<void>;
}

/** Governance repositories first, then admission.priority, then the oldest issue (lowest number on a tie). */
export function rankCandidates(candidates: ProjectIssueItem[], firstRepositories: string[], priority: string[]): ProjectIssueItem[] {
  const repoRank = (repository: string) => {
    const index = firstRepositories.findIndex((match) => repositoryMatches(match, repository));
    return index === -1 ? firstRepositories.length : index;
  };
  const priorityRank = (item: ProjectIssueItem) => {
    const names = item.labels.map(normalizeName);
    const title = normalizeName(item.title);
    const index = priority.findIndex((p) => names.includes(p) || title.includes(p) || normalizeName(item.repository) === p);
    return index === -1 ? priority.length : index;
  };
  return candidates
    .map((item) => ({ item, repo: repoRank(item.repository), rank: priorityRank(item) }))
    .sort((a, b) => a.repo - b.repo || a.rank - b.rank || a.item.createdAt.localeCompare(b.item.createdAt) || a.item.number - b.item.number)
    .map((r) => r.item);
}

/**
 * Runs the rule once. Whichever issue ranks first, parent or sub-issue, its
 * whole tree is the package. Only members whose card is in the backlog column
 * move: members outside the board, in any other column or closed stay where
 * they are (QA #262: the rule never adds cards to the board). Each moved card
 * gets a comment with the date and time. Never throws: failures become health
 * warnings, so the poll and the webhook carry on.
 */
export async function promoteBacklog(host: PromotionHost): Promise<string[]> {
  try {
    return await promote(host);
  } catch (error) {
    host.warn(`backlog promotion failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

async function promote(host: PromotionHost): Promise<string[]> {
  const { config, client } = host;
  const rule = config.backlogPromotion;
  const project = config.project;
  if (!rule.enabled || !project || !outboundAllowed(config)) return [];
  if ((await host.agents()).some((a) => a.status === "running")) return [];
  const meta = await host.projectMeta(project);
  const option = (status: string) => meta.options.find((o) => normalizeName(o.name) === status) ?? null;
  const from = option(rule.fromStatus);
  const to = option(rule.toStatus);
  const missing = [rule.fromStatus, rule.toStatus, ...rule.watchStatuses].filter((status) => !option(status));
  if (!from || !to || missing.length > 0) {
    host.warn(`backlog promotion: status ${missing.map((m) => `"${m}"`).join(", ")} does not exist in project ${project.owner}#${project.number}`);
    return [];
  }
  const watched = rule.watchStatuses.map((status) => option(status)!.name);
  if ((await projectItemCount(client, project, watched)) > 0) return [];

  const candidates = (await projectIssues(client, project, [from.name]))
    .filter((item) => item.state === "open" && normalizeName(item.column ?? "") === rule.fromStatus && host.inScope(item.repository));
  const chosen = rankCandidates(candidates, rule.firstRepositories, config.admission.priority)[0];
  if (!chosen) return [];

  // paperclip#435: the sub-issue walk is GraphQL; below the reserve it waits
  // for the next pass instead of moving half a package.
  if (!client.graphqlReadAllowed()) {
    host.warn("backlog promotion waits: GitHub GraphQL budget is below the reserve or in a refusal backoff (paperclip#435)");
    return [];
  }
  const tree = await issueFamily(client, chosen.nodeId);
  const root = tree[0] ?? { number: chosen.number, repository: chosen.repository };
  const family = tree.filter((m) => m.state === "open" && host.inScope(m.repository));
  if (!family.some((m) => m.nodeId === chosen.nodeId)) family.push({ nodeId: chosen.nodeId, number: chosen.number, repository: chosen.repository, state: "open" });
  const states = await client.projectStates(family.map((m) => m.nodeId), project);
  const members = family.flatMap((m) => {
    const state = states.get(m.nodeId);
    return state && normalizeName(state.column ?? "") === rule.fromStatus ? [{ ...m, itemId: state.itemId }] : [];
  });
  const size = members.length <= 1 ? "pacote de 1 tarefa" : `pacote ${root.repository}#${root.number} com ${members.length} tarefas`;
  const at = host.now();
  const moved: string[] = [];
  for (const member of members) {
    const key = `${member.repository}#${member.number}`;
    try {
      await client.setProjectColumn(meta, member.itemId, to.id);
      host.remember(member.nodeId, { itemId: member.itemId, column: to.name });
      moved.push(key);
    } catch (error) {
      host.warn(`backlog promotion failed for ${key}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    await host.outbound(() => client.addComment(member.repository, member.number,
      `Promovida de ${from.name} para ${to.name} em ${at} (UTC) pela regra automática do plugin: ${watched.join(", ")} vazias e nenhum agente executando (${size}).`));
  }
  if (moved.length > 0) host.logger.info("backlog package promoted", { companyId: host.companyId, chosen: `${chosen.repository}#${chosen.number}`, moved });
  return moved;
}
