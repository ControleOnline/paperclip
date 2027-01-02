import { OPEN_ISSUE_KEY, normalizeName, type GitHubConnectorConfig } from "./config.js";
import type { GitHubRawComment, GitHubRawIssue, GitHubRawUser, ProjectItemState } from "./github-client.js";
import { portugueseFlowLabels, toEnglishLabels } from "./english-labels.js";
import { PROVIDER_KEY, type ExternalActor, type ExternalComment, type ExternalTask, type StateCategory } from "./types.js";

const PRIORITY_LABELS: Record<string, number> = {
  p0: 0, critical: 0, urgent: 0, blocker: 0,
  p1: 1, high: 1,
  p2: 2, medium: 2,
  p3: 3, low: 3,
  p4: 4, trivial: 4,
};

function iso(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function neutralizeMentions(text: string): string {
  return text.replace(/(^|[^\w`])@(?=[\w-])/g, "$1@​");
}

export function labelNames(raw: GitHubRawIssue["labels"]): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((l) => (typeof l === "string" ? l : l?.name ?? "")).filter((l) => l.length > 0).map(normalizeName);
}

export function priorityFromLabels(labels: string[]): number | null {
  for (const label of labels) {
    const key = label.replace(/^(priority|prio|p)[:/ _-]+/, "");
    if (key in PRIORITY_LABELS) return PRIORITY_LABELS[key] ?? null;
    if (label in PRIORITY_LABELS) return PRIORITY_LABELS[label] ?? null;
  }
  return null;
}

export function repositoryOf(raw: GitHubRawIssue, fallback: string | null): string {
  const match = raw.repository_url ? /\/repos\/([^/]+\/[^/]+)$/.exec(raw.repository_url) : null;
  return match?.[1] ?? fallback ?? "";
}

/**
 * A closed issue is terminal. An open issue takes its project column, or
 * "open" outside any column: a reopen status wins over an open status, and
 * any other state is idle.
 */
export function resolveStateCategory(
  config: Pick<GitHubConnectorConfig, "openStatuses" | "reopenStatuses">,
  state: { issueState: "open" | "closed"; column: string | null },
): { name: string; category: StateCategory; mapped: boolean } {
  if (state.issueState === "closed") return { name: "closed", category: "terminal", mapped: true };
  const name = state.column ?? OPEN_ISSUE_KEY;
  const key = normalizeName(name);
  if (config.reopenStatuses.includes(key)) return { name, category: "reopen", mapped: true };
  if (config.openStatuses.includes(key)) return { name, category: "active", mapped: true };
  return { name, category: "idle", mapped: false };
}

export function actorFrom(raw: GitHubRawUser | null | undefined, serviceAccountLogin: string | null): ExternalActor | null {
  const login = raw?.login;
  if (!login) return null;
  return {
    providerKey: PROVIDER_KEY,
    externalUserId: login,
    displayName: login,
    mappedUserId: null,
    mappedAgentId: null,
    isConnectorServiceAccount: serviceAccountLogin !== null && normalizeName(login) === normalizeName(serviceAccountLogin),
    isBot: raw?.type === "Bot" || login.toLowerCase().endsWith("[bot]"),
  };
}

export function normalizeIssue(raw: GitHubRawIssue, repository: string, config: GitHubConnectorConfig, serviceAccountLogin: string | null, project: ProjectItemState | null): ExternalTask {
  const issueState = raw.state === "closed" ? "closed" : "open";
  const column = project?.column ?? null;
  const state = resolveStateCategory(config, { issueState, column });
  // paperclip#454: the single read point of issue labels. A Portuguese flow
  // label is read as its English name; the engine writes the fix back.
  const read = labelNames(raw.labels);
  const portuguese = portugueseFlowLabels(read);
  const labels = toEnglishLabels(read);
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  return {
    providerKey: PROVIDER_KEY,
    externalId: String(raw.id),
    externalKey: `${repository}#${raw.number}`,
    title: raw.title?.trim() || `${repository}#${raw.number}`,
    description: body ? neutralizeMentions(body) : null,
    state: { name: state.name, category: state.category },
    priority: priorityFromLabels(labels),
    assignees: (raw.assignees ?? []).map((a) => actorFrom(a, serviceAccountLogin)).filter((a): a is ExternalActor => a !== null),
    labels,
    blockedBy: [],
    url: raw.html_url ?? `${config.webBaseUrl}/${repository}/issues/${raw.number}`,
    branchName: null,
    dueAt: iso(raw.milestone?.due_on),
    createdAt: iso(raw.created_at),
    updatedAt: iso(raw.updated_at),
    revision: `${raw.updated_at ?? ""}|${column ?? ""}`,
    envelope: {
      host: config.host,
      repository,
      number: raw.number,
      nodeId: raw.node_id ?? null,
      issueState,
      stateReason: raw.state_reason ?? null,
      projectColumn: column,
      projectItemId: project?.itemId ?? null,
      milestone: raw.milestone?.title ?? null,
      stateMapped: state.mapped,
      parentKey: parentKeyOf(raw.parent_issue_url),
      ...(portuguese.length > 0 ? { portugueseLabels: portuguese } : {}),
    },
  };
}

export function normalizeComment(raw: GitHubRawComment, serviceAccountLogin: string | null): ExternalComment {
  const actor = actorFrom(raw.user, serviceAccountLogin) ?? {
    providerKey: PROVIDER_KEY,
    externalUserId: "unknown",
    displayName: "GitHub user",
    mappedUserId: null,
    mappedAgentId: null,
    isConnectorServiceAccount: false,
  };
  return {
    externalCommentId: String(raw.id),
    actor,
    authorAssociation: typeof raw.author_association === "string" ? raw.author_association.toUpperCase() : null,
    body: neutralizeMentions(typeof raw.body === "string" ? raw.body : ""),
    url: raw.html_url ?? null,
    createdAt: iso(raw.created_at),
    updatedAt: iso(raw.updated_at),
  };
}

export function toPaperclipPriority(priority: number | null): "critical" | "high" | "medium" | "low" {
  if (priority === null) return "medium";
  if (priority <= 0) return "critical";
  if (priority === 1) return "high";
  if (priority === 2) return "medium";
  return "low";
}

/** paperclip#385: "owner/repo#n" of a REST parent_issue_url, or null. */
export function parentKeyOf(url: string | null | undefined): string | null {
  const match = url ? /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url) : null;
  return match ? `${match[1]}#${match[2]}` : null;
}
