import { normalizeName, outboundAllowed, type GitHubConnectorConfig } from "./config.js";
import { stageRoles } from "./board-machine.js";
import { classifyDesign, designGateSatisfied, designPolicyOf } from "./design.js";
import type { PromotionHost } from "./backlog-promotion.js";
import { projectIssues, type ProjectIssueItem } from "./project-queries.js";
import type { GitHubRawIssue } from "./github-client.js";

const PRODUCTION_LABEL = "agent:devops:production";
/** An unchecked Markdown task-list item ("- [ ] ..." / "* [ ] ..." / "1. [ ] ..."). */
const OPEN_CHECKLIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[ \]/m;

/**
 * agents-brain-community#723 (api-platform-integration#455): a parent whose
 * own delivery is already in production stays open on purpose while a
 * sub-issue is open (the production close, CON-1741, skips it). Nothing
 * closed it once the last sub-issue closed, so it depended on someone
 * remembering. True when the open parent carries agent:devops:production,
 * GitHub reports every sub-issue closed, and its body has no unchecked
 * checklist item (pending infra work keeps it open for a person).
 */
export function deliveredParentComplete(raw: Pick<GitHubRawIssue, "state" | "labels" | "body" | "sub_issues_summary">): boolean {
  if (raw.state !== "open") return false;
  const total = raw.sub_issues_summary?.total ?? 0;
  if (total <= 0 || (raw.sub_issues_summary?.completed ?? 0) < total) return false;
  const labels = (raw.labels ?? []).map((l) => normalizeName(typeof l === "string" ? l : l.name ?? ""));
  if (!labels.includes(PRODUCTION_LABEL)) return false;
  return !OPEN_CHECKLIST_ITEM.test(raw.body ?? "");
}

/**
 * ControleOnline fork (paperclip#385): finish the package of an admitted parent.
 *
 * The backlog promotion (#262/#499) moves a whole package only when the board
 * is idle. A parent already admitted (app-community#2255, in Ready/Working/In
 * Review) whose agent then opened sub-issues in the backlog column waited on
 * those children forever: with Ready never empty, the idle rule never ran, and
 * the children carried no stage label for anyone to pick up.
 *
 * Here, on every poll and whatever the board load, an open sub-issue in the
 * backlog column whose open parent sits in an admitted column moves to the
 * queue column. When it has no stage label it gets the first one: Design/UX
 * when the design gate is still open and the task has UI, Developer otherwise.
 * The child then enters through the normal admission (one task per agent, the
 * ceiling), and paperclip#384 already hands it the parent's priority through
 * the sub-issue edge.
 *
 * R10 still holds for people: only a child an agent opened (a GitHub App/bot
 * account, an agent login or the connector account) moves. A child a person
 * opened, or a parent still in the backlog, stays where it is.
 */

/** Columns (normalized) where a parent counts as admitted. */
export function admittedColumns(config: Pick<GitHubConnectorConfig, "backlogPromotion">): string[] {
  const rule = config.backlogPromotion;
  return [...new Set([rule.toStatus, ...rule.watchStatuses, "in review"])].filter((c) => c !== rule.fromStatus);
}

/** True when an agent, not a person, opened the issue. */
export function openedByAgent(item: Pick<ProjectIssueItem, "author">, config: Pick<GitHubConnectorConfig, "agentLogins" | "serviceAccountLogin">): boolean {
  const author = item.author;
  if (!author) return false;
  if (author.isBot) return true;
  const login = normalizeName(author.login);
  if (login.endsWith("[bot]")) return true;
  if (config.serviceAccountLogin && normalizeName(config.serviceAccountLogin) === login) return true;
  return config.agentLogins.includes(login);
}

/** The first stage label a child needs, or null when it already carries one. */
export function firstStageLabel(item: Pick<ProjectIssueItem, "labels" | "title" | "repository">, config: Pick<GitHubConnectorConfig, "design">): string | null {
  if (stageRoles(item.labels).length > 0) return null;
  const policy = designPolicyOf(config);
  if (!policy.enabled || designGateSatisfied(item.labels, policy)) return "agent:developer";
  const decision = classifyDesign({ labels: item.labels, title: item.title, envelope: { repository: item.repository } }, policy);
  return decision.value === "required" ? "agent:design-ux" : "agent:developer";
}

/** Runs the rule once. Never throws: failures become health warnings. */
export async function completeAdmittedPackages(host: PromotionHost): Promise<string[]> {
  try {
    return await complete(host);
  } catch (error) {
    host.warn(`package completion failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

async function complete(host: PromotionHost): Promise<string[]> {
  const { config, client } = host;
  const rule = config.backlogPromotion;
  const project = config.project;
  if (!rule.enabled || !rule.completeAdmitted || !project || !outboundAllowed(config)) return [];
  const meta = await host.projectMeta(project);
  const option = (status: string) => meta.options.find((o) => normalizeName(o.name) === status) ?? null;
  const from = option(rule.fromStatus);
  const to = option(rule.toStatus);
  if (!from || !to) return [];

  const children = (await projectIssues(client, project, [from.name])).filter((item) =>
    item.state === "open"
    && normalizeName(item.column ?? "") === rule.fromStatus
    && host.inScope(item.repository)
    && item.parent?.state === "open"
    && openedByAgent(item, config));
  if (children.length === 0) return [];

  const parentIds = [...new Set(children.map((c) => c.parent!.nodeId))];
  const parents = await client.projectStates(parentIds, project);
  const admitted = new Set(admittedColumns(config));
  const at = host.now();
  const moved: string[] = [];
  for (const child of children) {
    const parent = child.parent!;
    const parentColumn = normalizeName(parents.get(parent.nodeId)?.column ?? "");
    if (!admitted.has(parentColumn)) continue;
    const key = `${child.repository}#${child.number}`;
    const parentKey = `${parent.repository}#${parent.number}`;
    const label = firstStageLabel(child, config);
    try {
      // Label first: the card must never reach the queue column without an owner.
      if (label) await client.addLabels(child.repository, child.number, [label]);
      await client.setProjectColumn(meta, child.itemId, to.id);
      host.remember(child.nodeId, { itemId: child.itemId, column: to.name });
      moved.push(key);
    } catch (error) {
      host.warn(`package completion failed for ${key}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    await host.outbound(() => client.addComment(child.repository, child.number,
      `Promovida de ${from.name} para ${to.name} em ${at} (UTC) pela regra automática do plugin: a mãe ${parentKey} já foi admitida (${parents.get(parent.nodeId)?.column ?? parentColumn}) e o pacote anda inteiro${label ? `; estágio inicial \`${label}\`` : ""}.`));
  }
  if (moved.length > 0) host.logger.info("admitted package completed", { companyId: host.companyId, moved });
  return moved;
}
