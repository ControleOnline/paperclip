import type { ErrorCategory } from "./types.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface GitHubRawUser {
  login?: string;
  id?: number;
  type?: string;
}

export interface GitHubRawIssue {
  id: number;
  node_id?: string;
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  state_reason?: string | null;
  html_url?: string;
  user?: GitHubRawUser | null;
  assignees?: GitHubRawUser[] | null;
  labels?: Array<string | { name?: string }>;
  milestone?: { title?: string; due_on?: string | null } | null;
  created_at?: string;
  updated_at?: string;
  pull_request?: unknown;
  repository_url?: string;
}

export interface GitHubRawComment {
  id: number;
  body?: string | null;
  user?: GitHubRawUser | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ProjectItemState {
  itemId: string;
  column: string | null;
}

/** An issue card of a Projects v2 board (#262). */
export interface ProjectIssueItem {
  itemId: string;
  column: string | null;
  nodeId: string;
  number: number;
  repository: string;
  state: string;
  title: string;
  createdAt: string;
  labels: string[];
}

/** A member of a sub-issue tree (#262). */
export interface FamilyIssue {
  nodeId: string;
  number: number;
  repository: string;
  state: string;
}

export interface ProjectRef {
  owner: string;
  ownerType: "organization" | "user";
  number: number;
  statusField: string;
}

/** Projects v2 item filter for these status names. */
export function statusFilter(statusField: string, columns: string[]): string {
  const field = /^[A-Za-z0-9_-]+$/.test(statusField) ? statusField.toLowerCase() : `"${statusField.replace(/"/g, "")}"`;
  return `${field}:${columns.map((c) => `"${c.replace(/"/g, "")}"`).join(",")}`;
}

/** Hard cap of the sub-issue tree walk; GitHub allows 100 sub-issues per parent and 8 levels. */
export const MAX_FAMILY_SIZE = 5000;

export interface ProjectMeta {
  projectId: string;
  fieldId: string;
  options: Array<{ id: string; name: string }>;
}

export class GitHubError extends Error {
  readonly category: ErrorCategory;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(category: ErrorCategory, message: string, status: number | null = null, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "GitHubError";
    this.category = category;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function graphqlUrl(apiBaseUrl: string): string {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return base.endsWith("/api/v3") ? `${base.slice(0, -3)}graphql` : `${base}/graphql`;
}

function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match?.[1]) return match[1];
  }
  return null;
}

function repoPath(repository: string): string {
  const [owner, name] = repository.split("/");
  return `/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}`;
}

/**
 * ControleOnline fork (#81): a read that fails to arrive (timeout, network) or
 * gets a 5xx is retried this many times, waiting TRANSIENT_RETRY_BASE_MS, then
 * twice that, so one slow response does not fail the whole sync cycle.
 */
export const MAX_TRANSIENT_READ_RETRIES = 2;
/** #266: redirect hops followed for a renamed/transferred repository. */
export const MAX_REDIRECTS = 3;
export const TRANSIENT_RETRY_BASE_MS = 500;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class GitHubClient {
  private readonly base: string;
  /**
   * Login the token acts as, when the auth layer already knows it (a GitHub App
   * installation token acts as "<app-slug>[bot]" and cannot call GET /user).
   */
  serviceLogin: string | null = null;

  constructor(
    apiBaseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {
    this.base = apiBaseUrl.replace(/\/+$/, "");
  }

  /**
   * ControleOnline fork (#266): the host's plugin fetch never follows
   * redirects (SSRF guard), so a renamed or transferred repository answers
   * 301 (GET) or 307/308 (any method) and every read of its old name failed.
   * Follow the Location here, only to the same API origin and at most
   * MAX_REDIRECTS times; each hop goes back through the host's guarded fetch.
   */
  private async send(method: string, url: string, body?: unknown): Promise<Response> {
    let target = url;
    for (let hops = 0; ; hops += 1) {
      const response = await this.sendWithRetry(method, target, body);
      const next = this.redirectTarget(method, response);
      if (!next) return this.check(method, target, response);
      if (hops >= MAX_REDIRECTS) {
        throw new GitHubError("provider_status", `GitHub ${method} ${this.pathOf(url)} redirected more than ${MAX_REDIRECTS} times`, response.status);
      }
      target = next;
    }
  }

  private redirectTarget(method: string, response: Response): string | null {
    const followable = response.status === 307 || response.status === 308 || (method === "GET" && (response.status === 301 || response.status === 302));
    if (!followable) return null;
    const location = response.headers.get("location");
    if (!location) return null;
    let next: URL;
    try {
      next = new URL(location, `${this.base}/`);
    } catch {
      return null;
    }
    const base = new URL(this.base);
    if (next.origin !== base.origin || !next.pathname.startsWith(base.pathname.replace(/\/+$/, ""))) return null;
    return next.toString();
  }

  private pathOf(url: string): string {
    return url.replace(this.base, "").split("?")[0] ?? url;
  }

  private async sendWithRetry(method: string, url: string, body?: unknown): Promise<Response> {
    for (let retries = 0; ; retries += 1) {
      const canRetry = method === "GET" && retries < MAX_TRANSIENT_READ_RETRIES;
      let response: Response;
      try {
        response = await this.sendOnce(method, url, body);
      } catch (error) {
        if (canRetry && error instanceof GitHubError && error.category === "provider_request") {
          await this.sleep(TRANSIENT_RETRY_BASE_MS * 2 ** retries);
          continue;
        }
        throw error;
      }
      if (canRetry && response.status >= 500) {
        await this.sleep(TRANSIENT_RETRY_BASE_MS * 2 ** retries);
        continue;
      }
      return response;
    }
  }

  private async sendOnce(method: string, url: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "paperclip-github-issues",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new GitHubError("provider_request", `GitHub request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return response;
  }

  private check(method: string, url: string, response: Response): Response {
    const path = url.replace(this.base, "").split("?")[0];
    if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : Number.isFinite(reset) && reset > 0 ? Math.max(0, Math.ceil(reset - Date.now() / 1000)) : null;
      throw new GitHubError("provider_rate_limited", "GitHub rate limit reached", response.status, wait);
    }
    if (response.status === 401 || response.status === 403) {
      throw new GitHubError("provider_auth", `GitHub rejected credentials for ${method} ${path} (${response.status})`, response.status);
    }
    if (!response.ok) throw new GitHubError("provider_status", `GitHub ${method} ${path} returned ${response.status}`, response.status);
    return response;
  }

  private async json<T>(response: Response, label: string): Promise<T> {
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GitHubError("provider_payload", `GitHub returned invalid JSON for ${label}`, response.status);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.json<T>(await this.send(method, `${this.base}${path}`, body), path.split("?")[0] ?? path);
  }

  private async paginate<T>(path: string, limit: number): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = `${this.base}${path}`;
    while (url && out.length < limit) {
      const response: Response = await this.send("GET", url);
      const page = await this.json<T[]>(response, path.split("?")[0] ?? path);
      if (!Array.isArray(page)) throw new GitHubError("provider_payload", `GitHub ${path.split("?")[0]} did not return a list`);
      out.push(...page);
      url = nextLink(response.headers.get("link"));
    }
    return out.slice(0, limit);
  }

  async viewerLogin(): Promise<string | null> {
    if (this.serviceLogin) return this.serviceLogin;
    try {
      const me = await this.request<GitHubRawUser>("GET", "/user");
      return me?.login ?? null;
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  }

  async listRepositories(owner: string, limit = 500): Promise<string[]> {
    let repos: Array<{ full_name?: string; archived?: boolean; has_issues?: boolean }>;
    try {
      repos = await this.paginate(`/orgs/${encodeURIComponent(owner)}/repos?per_page=100&type=all`, limit);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error;
      repos = await this.paginate(`/users/${encodeURIComponent(owner)}/repos?per_page=100&type=owner`, limit);
    }
    return repos.filter((r) => r.full_name && !r.archived && r.has_issues !== false).map((r) => r.full_name as string);
  }

  /** JSON content of a repository file; null when the file does not exist. */
  async fileJson(repository: string, path: string, ref: string | null): Promise<unknown> {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const filePath = path.split("/").map(encodeURIComponent).join("/");
    let file: { content?: string; encoding?: string } | undefined;
    try {
      file = await this.request<{ content?: string; encoding?: string }>("GET", `${repoPath(repository)}/contents/${filePath}${query}`);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
    if (!file?.content || file.encoding !== "base64") throw new GitHubError("provider_payload", `GitHub returned no content for ${repository}/${path}`);
    try {
      return JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
    } catch {
      throw new GitHubError("provider_payload", `${repository}/${path} is not valid JSON`);
    }
  }

  async listIssues(repository: string, options: { since: string | null; labels: string[]; state: "open" | "all" }, limit = 1000): Promise<GitHubRawIssue[]> {
    const query = new URLSearchParams({ state: options.state, sort: "updated", direction: "asc", per_page: "100" });
    if (options.since) query.set("since", options.since);
    if (options.labels.length > 0) query.set("labels", options.labels.join(","));
    const issues = await this.paginate<GitHubRawIssue>(`${repoPath(repository)}/issues?${query.toString()}`, limit);
    return issues.filter((issue) => !issue.pull_request);
  }

  async getIssue(repository: string, number: number): Promise<GitHubRawIssue | null> {
    try {
      const issue = await this.request<GitHubRawIssue>("GET", `${repoPath(repository)}/issues/${number}`);
      return issue && !issue.pull_request ? issue : null;
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return null;
      throw error;
    }
  }

  /** paperclip#285: whether the connector can still read the repository (404/403/410 = no). */
  async repositoryReadable(repository: string): Promise<boolean> {
    try {
      return Boolean(await this.request<{ id: number }>("GET", repoPath(repository)));
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 403 || error.status === 404 || error.status === 410)) return false;
      throw error;
    }
  }

  async listComments(repository: string, number: number, limit = 500): Promise<GitHubRawComment[]> {
    return this.paginate<GitHubRawComment>(`${repoPath(repository)}/issues/${number}/comments?per_page=100`, limit);
  }

  async addComment(repository: string, number: number, body: string): Promise<string> {
    const result = await this.request<{ id: number }>("POST", `${repoPath(repository)}/issues/${number}/comments`, { body });
    return String(result?.id ?? "");
  }

  async addLabels(repository: string, number: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    await this.request("POST", `${repoPath(repository)}/issues/${number}/labels`, { labels });
  }

  async removeLabel(repository: string, number: number, label: string): Promise<void> {
    try {
      await this.request("DELETE", `${repoPath(repository)}/issues/${number}/labels/${encodeURIComponent(label)}`);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error;
    }
  }

  async closeIssue(repository: string, number: number): Promise<void> {
    await this.request("PATCH", `${repoPath(repository)}/issues/${number}`, { state: "closed", state_reason: "completed" });
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const result = await this.json<{ data?: T; errors?: Array<{ message?: string }> }>(
      await this.send("POST", graphqlUrl(this.base), { query, variables }),
      "graphql",
    );
    if (result?.errors?.length) {
      throw new GitHubError("provider_payload", `GitHub GraphQL error: ${result.errors.map((e) => e.message ?? "unknown").join("; ")}`);
    }
    if (!result?.data) throw new GitHubError("provider_payload", "GitHub GraphQL response has no data");
    return result.data;
  }

  async issueByNodeId(nodeId: string): Promise<{ repository: string; number: number } | null> {
    const data = await this.graphql<{ node?: { number?: number; repository?: { nameWithOwner?: string } } | null }>(
      "query($id: ID!) { node(id: $id) { ... on Issue { number repository { nameWithOwner } } } }",
      { id: nodeId },
    );
    const node = data.node;
    return node?.number && node.repository?.nameWithOwner ? { repository: node.repository.nameWithOwner, number: node.number } : null;
  }

  async projectStates(nodeIds: string[], project: { owner: string; number: number; statusField: string }): Promise<Map<string, ProjectItemState>> {
    const out = new Map<string, ProjectItemState>();
    for (let i = 0; i < nodeIds.length; i += 50) {
      const ids = nodeIds.slice(i, i + 50);
      const data = await this.graphql<{ nodes: Array<{ id?: string; projectItems?: { nodes?: Array<{ id: string; project?: { number?: number; owner?: { login?: string } }; fieldValueByName?: { name?: string } | null }> } } | null> }>(
        `query($ids: [ID!]!, $field: String!) { nodes(ids: $ids) { ... on Issue { id projectItems(first: 5) { nodes { id project { number owner { ... on Organization { login } ... on User { login } } } fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } } }`,
        { ids, field: project.statusField },
      );
      for (const node of data.nodes ?? []) {
        if (!node?.id) continue;
        const item = node.projectItems?.nodes?.find((candidate) =>
          candidate.project?.number === project.number && (candidate.project.owner?.login ?? "").toLowerCase() === project.owner.toLowerCase());
        if (item) out.set(node.id, { itemId: item.id, column: item.fieldValueByName?.name ?? null });
      }
    }
    return out;
  }

  /**
   * Every item of the project in a few paginated queries, keyed by issue node
   * id. One poll over hundreds of open issues used to ask nodes(50) x
   * projectItems for each of them and burned the GraphQL budget (#280); the
   * board itself is the cheaper source of the same column state.
   */
  async projectBoardStates(project: { owner: string; ownerType: "organization" | "user"; number: number; statusField: string }): Promise<Map<string, ProjectItemState>> {
    const out = new Map<string, ProjectItemState>();
    const root = project.ownerType === "user" ? "user" : "organization";
    let after: string | null = null;
    for (let page = 0; page < 20; page++) {
      const data: Record<string, { projectV2?: { items?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ id: string; fieldValueByName?: { name?: string } | null; content?: { id?: string } | null }> } } | null } | null> =
        await this.graphql(
          `query($login: String!, $number: Int!, $field: String!, $after: String) { ${root}(login: $login) { projectV2(number: $number) { items(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } } content { ... on Issue { id } } } } } } }`,
          { login: project.owner, number: project.number, field: project.statusField, after },
        );
      const items = data[root]?.projectV2?.items;
      if (!items) throw new GitHubError("config_invalid", `GitHub project ${project.owner}#${project.number} was not found`);
      for (const item of items.nodes ?? []) {
        if (item.content?.id) out.set(item.content.id, { itemId: item.id, column: item.fieldValueByName?.name ?? null });
      }
      if (!items.pageInfo?.hasNextPage || !items.pageInfo.endCursor) break;
      after = items.pageInfo.endCursor;
    }
    return out;
  }

  async projectMeta(project: { owner: string; ownerType: "organization" | "user"; number: number; statusField: string }): Promise<ProjectMeta> {
    const root = project.ownerType === "user" ? "user" : "organization";
    const data = await this.graphql<Record<string, { projectV2?: { id?: string; field?: { id?: string; options?: Array<{ id: string; name: string }> } | null } | null } | null>>(
      `query($login: String!, $number: Int!, $field: String!) { ${root}(login: $login) { projectV2(number: $number) { id field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } } } } }`,
      { login: project.owner, number: project.number, field: project.statusField },
    );
    const p = data[root]?.projectV2;
    if (!p?.id || !p.field?.id) throw new GitHubError("config_invalid", `GitHub project ${project.owner}#${project.number} or its field "${project.statusField}" was not found`);
    return { projectId: p.id, fieldId: p.field.id, options: p.field.options ?? [] };
  }

  /** Number of items in these columns of a Projects v2 board (#262). */
  async projectItemCount(project: ProjectRef, columns: string[]): Promise<number> {
    const root = project.ownerType === "user" ? "user" : "organization";
    const data = await this.graphql<Record<string, { projectV2?: { items?: { totalCount?: number } } | null } | null>>(
      `query($login: String!, $number: Int!, $query: String!) { ${root}(login: $login) { projectV2(number: $number) { items(first: 1, query: $query) { totalCount } } } }`,
      { login: project.owner, number: project.number, query: statusFilter(project.statusField, columns) },
    );
    const count = data[root]?.projectV2?.items?.totalCount;
    if (typeof count !== "number") throw new GitHubError("provider_payload", `GitHub project ${project.owner}#${project.number} returned no item count`);
    return count;
  }

  /** Open issue cards in these columns of a Projects v2 board (#262). */
  async projectIssues(project: ProjectRef, columns: string[], limit = 5000): Promise<ProjectIssueItem[]> {
    const root = project.ownerType === "user" ? "user" : "organization";
    const out: ProjectIssueItem[] = [];
    let after: string | null = null;
    type Page = { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ id: string; fieldValueByName?: { name?: string } | null; content?: { __typename?: string; id?: string; number?: number; state?: string; title?: string; createdAt?: string; repository?: { nameWithOwner?: string }; labels?: { nodes?: Array<{ name?: string }> } } | null }> };
    do {
      const data: Record<string, { projectV2?: { items?: Page } | null } | null> = await this.graphql(
        `query($login: String!, $number: Int!, $query: String!, $field: String!, $after: String) { ${root}(login: $login) { projectV2(number: $number) { items(first: 100, after: $after, query: $query) { pageInfo { hasNextPage endCursor } nodes { id fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } } content { __typename ... on Issue { id number state title createdAt repository { nameWithOwner } labels(first: 50) { nodes { name } } } } } } } } }`,
        { login: project.owner, number: project.number, query: `is:issue is:open ${statusFilter(project.statusField, columns)}`, field: project.statusField, after },
      );
      const page: Page | undefined = data[root]?.projectV2?.items;
      for (const node of page?.nodes ?? []) {
        const c = node.content;
        if (c?.__typename !== "Issue" || !c.id || !c.number || !c.repository?.nameWithOwner) continue;
        out.push({
          itemId: node.id,
          column: node.fieldValueByName?.name ?? null,
          nodeId: c.id,
          number: c.number,
          repository: c.repository.nameWithOwner,
          state: (c.state ?? "").toLowerCase(),
          title: c.title ?? "",
          createdAt: c.createdAt ?? "",
          labels: (c.labels?.nodes ?? []).map((l) => l.name ?? "").filter(Boolean),
        });
      }
      after = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor ?? null : null;
    } while (after && out.length < limit);
    return out.slice(0, limit);
  }

  /**
   * The whole sub-issue tree an issue belongs to (#262): climbs to the topmost
   * parent, then walks every sub-issue below it. An issue with neither parent
   * nor sub-issues is a tree of one.
   */
  async issueFamily(nodeId: string): Promise<FamilyIssue[]> {
    let root = nodeId;
    const climbed = new Set<string>([root]);
    for (;;) {
      const data = await this.graphql<{ node?: { id?: string; parent?: { id?: string } | null } | null }>(
        "query($id: ID!) { node(id: $id) { ... on Issue { id parent { id } } } }",
        { id: root },
      );
      const parent = data.node?.parent?.id;
      if (!parent || climbed.has(parent)) break;
      climbed.add(parent);
      root = parent;
    }
    const out: FamilyIssue[] = [];
    const seen = new Set<string>();
    const queue = [root];
    while (queue.length > 0 && out.length < MAX_FAMILY_SIZE) {
      const id = queue.shift() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      let after: string | null = null;
      let first = true;
      do {
        type Node = { id?: string; number?: number; state?: string; repository?: { nameWithOwner?: string }; subIssues?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ id?: string }> } };
        const data: { node?: Node | null } = await this.graphql(
          "query($id: ID!, $after: String) { node(id: $id) { ... on Issue { id number state repository { nameWithOwner } subIssues(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } } } }",
          { id, after },
        );
        const node = data.node;
        if (!node?.id) break;
        if (first && node.number && node.repository?.nameWithOwner) {
          out.push({ nodeId: node.id, number: node.number, repository: node.repository.nameWithOwner, state: (node.state ?? "").toLowerCase() });
        }
        first = false;
        for (const child of node.subIssues?.nodes ?? []) if (child.id && !seen.has(child.id)) queue.push(child.id);
        after = node.subIssues?.pageInfo?.hasNextPage ? node.subIssues.pageInfo.endCursor ?? null : null;
      } while (after);
    }
    return out;
  }

  /** Adds an issue (by node id) to a Projects v2 board; returns the item id. */
  async addProjectItem(projectId: string, contentId: string): Promise<string> {
    const data = await this.graphql<{ addProjectV2ItemById?: { item?: { id?: string } | null } | null }>(
      "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
      { project: projectId, content: contentId },
    );
    const itemId = data.addProjectV2ItemById?.item?.id;
    if (!itemId) throw new GitHubError("provider_payload", "GitHub addProjectV2ItemById returned no item id");
    return itemId;
  }

  async setProjectColumn(meta: ProjectMeta, itemId: string, optionId: string): Promise<void> {
    await this.graphql(
      "mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }",
      { project: meta.projectId, item: itemId, field: meta.fieldId, option: optionId },
    );
  }
}
