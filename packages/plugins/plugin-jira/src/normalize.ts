import { adfToMarkdown } from "./adf.js";
import { normalizeName, type JiraConnectorConfig } from "./config.js";
import type { JiraRawComment, JiraRawIssue } from "./jira-client.js";
import {
  PROVIDER_KEY,
  type ExternalActor,
  type ExternalAttachment,
  type ExternalComment,
  type ExternalTask,
  type ExternalTaskRef,
  type ExternalWebLink,
  type StateCategory,
} from "./types.js";

const PRIORITY_SCALE: Record<string, number> = {
  highest: 0,
  blocker: 0,
  critical: 0,
  high: 1,
  major: 1,
  medium: 2,
  low: 3,
  minor: 3,
  lowest: 4,
  trivial: 4,
};

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : null;
}

function s(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function iso(value: unknown): string | null {
  const raw = s(value);
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * A reopen status wins over an open status (matched by status name or ID).
 * With no open status configured, Jira's In Progress category opens a task.
 * Another status of the Done category is terminal; any other status is idle.
 */
export function resolveStateCategory(
  config: Pick<JiraConnectorConfig, "openStatuses" | "reopenStatuses">,
  status: { id: string | null; name: string; categoryKey: string | null },
): { category: StateCategory; mapped: boolean } {
  const keys = [normalizeName(status.name), ...(status.id ? [normalizeName(status.id)] : [])];
  if (keys.some((key) => config.reopenStatuses.includes(key))) return { category: "reopen", mapped: true };
  if (keys.some((key) => config.openStatuses.includes(key))) return { category: "active", mapped: true };
  if (config.openStatuses.length === 0 && status.categoryKey === "indeterminate") return { category: "active", mapped: true };
  if (status.categoryKey === "done") return { category: "terminal", mapped: true };
  return { category: "idle", mapped: false };
}

export function actorFrom(raw: unknown, serviceAccountId: string | null): ExternalActor | null {
  const o = obj(raw);
  const accountId = s(o?.accountId);
  if (!o || !accountId) return null;
  return {
    providerKey: PROVIDER_KEY,
    externalUserId: accountId,
    displayName: s(o.displayName) ?? "Jira user",
    mappedUserId: null,
    mappedAgentId: null,
    isConnectorServiceAccount: serviceAccountId !== null && accountId === serviceAccountId,
    isBot: s(o.accountType) === "app",
  };
}

function blockedByFrom(links: unknown): ExternalTaskRef[] {
  if (!Array.isArray(links)) return [];
  const out: ExternalTaskRef[] = [];
  for (const link of links) {
    const l = obj(link);
    const type = obj(l?.type);
    const inward = obj(l?.inwardIssue);
    if (!l || !inward || normalizeName(s(type?.inward) ?? "") !== "is blocked by") continue;
    const status = obj(obj(inward.fields)?.status);
    out.push({ externalId: String(inward.id ?? ""), externalKey: s(inward.key), state: s(status?.name) });
  }
  return out;
}

function relatedLinksFrom(links: unknown, siteUrl: string): ExternalWebLink[] {
  if (!Array.isArray(links)) return [];
  const out: ExternalWebLink[] = [];
  for (const link of links) {
    const l = obj(link);
    const type = obj(l?.type);
    const other = obj(l?.inwardIssue) ?? obj(l?.outwardIssue);
    const key = s(other?.key);
    if (!l || !key) continue;
    const verb = obj(l.inwardIssue) ? s(type?.inward) : s(type?.outward);
    const summary = s(obj(other?.fields)?.summary);
    out.push({ title: `${verb ?? "relates to"} ${key}${summary ? `: ${summary}` : ""}`, url: `${siteUrl}/browse/${key}` });
  }
  return out;
}

function attachmentsFrom(value: unknown): ExternalAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const a = obj(item);
    const url = s(a?.content);
    if (!a || !url) return [];
    return [{
      id: String(a.id ?? ""),
      filename: s(a.filename) ?? "attachment",
      url,
      mimeType: s(a.mimeType),
      size: typeof a.size === "number" ? a.size : null,
    }];
  });
}

export function normalizeIssue(raw: JiraRawIssue, config: JiraConnectorConfig, serviceAccountId: string | null): ExternalTask {
  const f = raw.fields ?? {};
  const status = obj(f.status);
  const statusCategory = obj(status?.statusCategory);
  const statusName = s(status?.name) ?? "Unknown";
  const resolved = resolveStateCategory(config, {
    id: s(status?.id),
    name: statusName,
    categoryKey: s(statusCategory?.key),
  });
  const description = adfToMarkdown(f.description);
  const lossy = new Set(description.lossyNodes);
  let acceptanceCriteria: string | null = null;
  const customFields: Record<string, unknown> = {};
  if (config.acceptanceCriteriaField) {
    const raw = f[config.acceptanceCriteriaField];
    const ac = adfToMarkdown(raw);
    ac.lossyNodes.forEach((n) => lossy.add(n));
    acceptanceCriteria = ac.markdown || null;
  }
  for (const rule of config.routingRules) {
    if (rule.kind === "custom_field" && rule.field && f[rule.field] !== undefined) customFields[rule.field] = f[rule.field];
  }
  const priorityName = s(obj(f.priority)?.name);
  const assignee = actorFrom(f.assignee, serviceAccountId);
  const project = obj(f.project);
  const parent = obj(f.parent);
  return {
    providerKey: PROVIDER_KEY,
    externalId: String(raw.id),
    externalKey: raw.key ?? null,
    title: s(f.summary) ?? raw.key ?? String(raw.id),
    description: description.markdown || null,
    state: { name: statusName, category: resolved.category },
    priority: priorityName ? (PRIORITY_SCALE[normalizeName(priorityName)] ?? null) : null,
    assignees: assignee ? [assignee] : [],
    labels: Array.isArray(f.labels) ? f.labels.filter((l): l is string => typeof l === "string").map(normalizeName) : [],
    blockedBy: blockedByFrom(f.issuelinks),
    url: raw.key ? `${config.siteUrl}/browse/${raw.key}` : null,
    branchName: null,
    dueAt: iso(f.duedate),
    createdAt: iso(f.created),
    updatedAt: iso(f.updated),
    revision: s(f.updated),
    envelope: {
      siteHost: config.siteHost,
      projectKey: s(project?.key),
      issueType: s(obj(f.issuetype)?.name),
      statusId: s(status?.id),
      statusCategoryKey: s(statusCategory?.key),
      rawPriority: priorityName,
      components: Array.isArray(f.components) ? f.components.map((c) => s(obj(c)?.name)).filter((c): c is string => c !== null) : [],
      parentKey: s(parent?.key),
      attachments: attachmentsFrom(f.attachment),
      webLinks: relatedLinksFrom(f.issuelinks, config.siteUrl),
      acceptanceCriteria,
      customFields,
      lossyNodes: [...lossy].sort(),
      stateMapped: resolved.mapped,
    },
  };
}

export function normalizeComment(raw: JiraRawComment, task: { externalKey: string | null }, config: JiraConnectorConfig, serviceAccountId: string | null): ExternalComment {
  const actor = actorFrom(raw.author, serviceAccountId) ?? {
    providerKey: PROVIDER_KEY,
    externalUserId: "unknown",
    displayName: "Jira user",
    mappedUserId: null,
    mappedAgentId: null,
    isConnectorServiceAccount: false,
  };
  return {
    externalCommentId: String(raw.id),
    actor,
    body: adfToMarkdown(raw.body).markdown,
    url: task.externalKey ? `${config.siteUrl}/browse/${task.externalKey}?focusedCommentId=${raw.id}` : null,
    createdAt: iso(raw.created),
    updatedAt: iso(raw.updated),
  };
}

export function toPaperclipPriority(priority: number | null): "critical" | "high" | "medium" | "low" {
  if (priority === null) return "medium";
  if (priority <= 0) return "critical";
  if (priority === 1) return "high";
  if (priority === 2) return "medium";
  return "low";
}
