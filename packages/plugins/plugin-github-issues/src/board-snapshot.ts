/**
 * paperclip#435: the Projects v2 board read over REST (core budget), kept out
 * of github-client.ts. One BoardSnapshots belongs to one GitHubClient, so the
 * snapshot lives for one sync pass (or one webhook) and is never stale across
 * passes. Column moves made through the same client update it.
 */

import { toEnglishLabels } from "./english-labels.js";

export interface ProjectItemState {
  itemId: string;
  column: string | null;
}

export interface ProjectMeta {
  projectId: string;
  fieldId: string;
  options: Array<{ id: string; name: string }>;
}

export interface BoardProject {
  owner: string;
  ownerType: "organization" | "user";
  number: number;
  statusField: string;
}

/** One card of the board as the REST API returns it. Issue cards carry their content; pull requests and drafts only count. */
export interface BoardItem {
  itemId: string;
  column: string | null;
  isIssue: boolean;
  nodeId: string | null;
  number: number | null;
  repository: string | null;
  state: string;
  title: string;
  createdAt: string;
  labels: string[];
  author: { login: string; isBot: boolean } | null;
  parent: { nodeId: string; number: number; repository: string; state: string } | null;
}

export interface BoardSnapshot {
  items: BoardItem[];
  byNode: Map<string, BoardItem>;
  byItem: Map<string, BoardItem>;
}

/** What the snapshot borrows from the client: its guarded, budgeted REST calls. */
export interface BoardTransport {
  paginate<T>(path: string, limit: number): Promise<T[]>;
  request<T>(method: string, path: string): Promise<T>;
  /** Maps a 404 of the project to a config error; other errors pass through. */
  notFound(project: BoardProject, error: unknown): unknown;
  configError(message: string): Error;
}

interface RestProjectField {
  id?: number | string;
  node_id?: string;
  name?: string | { raw?: string };
  data_type?: string;
  options?: Array<{ id?: string; name?: string | { raw?: string } }>;
}

interface RestProjectItem {
  node_id?: string;
  content_type?: string;
  content?: {
    node_id?: string;
    number?: number;
    state?: string;
    title?: string;
    created_at?: string;
    repository_url?: string;
    labels?: Array<string | { name?: string }>;
    user?: { login?: string; type?: string } | null;
  } | null;
  fields?: Array<{ id?: number | string; data_type?: string; value?: unknown }>;
}

function textOf(value: string | { raw?: string } | null | undefined): string | null {
  if (typeof value === "string") return value;
  return value?.raw ?? null;
}

function repositoryFromUrl(url: string | undefined): string | null {
  const match = /\/repos\/([^/]+)\/([^/?#]+)/.exec(url ?? "");
  return match ? `${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}` : null;
}

export function projectRoot(project: BoardProject): string {
  const kind = project.ownerType === "user" ? "users" : "orgs";
  return `/${kind}/${encodeURIComponent(project.owner)}/projectsV2/${project.number}`;
}

function projectKey(project: BoardProject): string {
  return `${project.ownerType}:${project.owner.toLowerCase()}#${project.number}:${project.statusField.toLowerCase()}`;
}

function toBoardItem(entry: RestProjectItem & { node_id: string }, statusId: string, parentId: string | null): BoardItem {
  const fields = entry.fields ?? [];
  const statusValue = fields.find((f) => String(f.id) === statusId)?.value as { name?: string | { raw?: string } } | null | undefined;
  const parentValue = parentId ? fields.find((f) => String(f.id) === parentId)?.value as { node_id?: string; number?: number; state?: string; repository_url?: string } | null | undefined : null;
  const content = entry.content ?? null;
  const parentRepo = repositoryFromUrl(parentValue?.repository_url);
  return {
    itemId: entry.node_id,
    column: textOf(statusValue?.name) ?? null,
    isIssue: entry.content_type === "Issue" && Boolean(content?.node_id),
    nodeId: content?.node_id ?? null,
    number: content?.number ?? null,
    repository: repositoryFromUrl(content?.repository_url),
    state: (content?.state ?? "").toLowerCase(),
    title: content?.title ?? "",
    createdAt: content?.created_at ?? "",
    // paperclip#454: Portuguese flow labels are read as their English name.
    labels: toEnglishLabels((content?.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean)),
    author: content?.user?.login ? { login: content.user.login, isBot: content.user.type === "Bot" } : null,
    parent: parentValue?.node_id && parentValue.number && parentRepo
      ? { nodeId: parentValue.node_id, number: parentValue.number, repository: parentRepo, state: (parentValue.state ?? "").toLowerCase() }
      : null,
  };
}

export class BoardSnapshots {
  private boards = new Map<string, Promise<BoardSnapshot>>();
  private fieldLists = new Map<string, Promise<RestProjectField[]>>();

  constructor(private readonly io: BoardTransport) {}

  /** Whether this client already read (or is reading) the board: lookups then cost nothing. */
  has(project: BoardProject): boolean {
    return this.boards.has(projectKey(project));
  }

  /** The fields of the project, read once per client. */
  private fields(project: BoardProject): Promise<RestProjectField[]> {
    const key = projectKey(project);
    let pending = this.fieldLists.get(key);
    if (!pending) {
      pending = this.io.paginate<RestProjectField>(`${projectRoot(project)}/fields?per_page=100`, 1000).catch((error: unknown) => {
        this.fieldLists.delete(key);
        throw this.io.notFound(project, error);
      });
      this.fieldLists.set(key, pending);
    }
    return pending;
  }

  private async statusField(project: BoardProject): Promise<RestProjectField> {
    const wanted = project.statusField.trim().toLowerCase();
    const field = (await this.fields(project)).find((f) => (textOf(f.name) ?? "").trim().toLowerCase() === wanted);
    if (!field?.id) throw this.io.configError(`GitHub project ${project.owner}#${project.number} has no field "${project.statusField}"`);
    return field;
  }

  /**
   * The whole board (GET .../projectsV2/N/items, 100 per page, following the
   * Link header), read once per client. Only the status and parent fields are
   * asked for; labels, title, author and state come with the issue content.
   * No page cap: the board passed 2,000 items (2026-12-24, ui-ppc#116).
   */
  snapshot(project: BoardProject): Promise<BoardSnapshot> {
    const key = projectKey(project);
    let pending = this.boards.get(key);
    if (!pending) {
      pending = this.load(project).catch((error: unknown) => {
        this.boards.delete(key);
        throw this.io.notFound(project, error);
      });
      this.boards.set(key, pending);
    }
    return pending;
  }

  private async load(project: BoardProject): Promise<BoardSnapshot> {
    const status = await this.statusField(project);
    const parentField = (await this.fields(project)).find((f) => f.data_type === "parent_issue");
    const fieldIds = [status.id, parentField?.id].filter((id) => id !== undefined && id !== null).join(",");
    const raw = await this.io.paginate<RestProjectItem>(`${projectRoot(project)}/items?per_page=100&fields=${encodeURIComponent(fieldIds)}`, 100_000);
    const parentId = parentField?.id === undefined ? null : String(parentField.id);
    const items = raw.flatMap((entry) => (entry.node_id ? [toBoardItem(entry as RestProjectItem & { node_id: string }, String(status.id), parentId)] : []));
    const byNode = new Map<string, BoardItem>();
    const byItem = new Map<string, BoardItem>();
    for (const item of items) {
      if (item.isIssue && item.nodeId) byNode.set(item.nodeId, item);
      byItem.set(item.itemId, item);
    }
    return { items, byNode, byItem };
  }

  /** The project and status field node ids with the column options (project + fields, no items). */
  async meta(project: BoardProject): Promise<ProjectMeta> {
    let projectNode: { node_id?: string } | undefined;
    try {
      projectNode = await this.io.request<{ node_id?: string }>("GET", projectRoot(project));
    } catch (error) {
      throw this.io.notFound(project, error);
    }
    const field = await this.statusField(project).catch(() => null);
    if (!projectNode?.node_id || !field?.node_id) throw this.io.configError(`GitHub project ${project.owner}#${project.number} or its field "${project.statusField}" was not found`);
    const options = (field.options ?? []).flatMap((o) => (o.id && textOf(o.name) ? [{ id: o.id, name: textOf(o.name) as string }] : []));
    return { projectId: projectNode.node_id, fieldId: field.node_id, options };
  }

  /** Snapshots already read (a pending read is left alone). */
  private async loaded(): Promise<BoardSnapshot[]> {
    const out: BoardSnapshot[] = [];
    for (const pending of this.boards.values()) {
      const board = await pending.catch(() => null);
      if (board) out.push(board);
    }
    return out;
  }

  /** A card the plugin just added (no column yet). */
  async learnAdded(contentId: string, itemId: string): Promise<void> {
    for (const board of await this.loaded()) {
      if (board.byNode.has(contentId)) continue;
      const item: BoardItem = { itemId, column: null, isIssue: true, nodeId: contentId, number: null, repository: null, state: "open", title: "", createdAt: "", labels: [], author: null, parent: null };
      board.items.push(item);
      board.byNode.set(contentId, item);
      board.byItem.set(itemId, item);
    }
  }

  /** A column move the plugin just made. */
  async learnColumn(itemId: string, column: string): Promise<void> {
    for (const board of await this.loaded()) {
      const item = board.byItem.get(itemId);
      if (item) item.column = column;
    }
  }
}
