import type { PullRequestFile } from "./database-review.js";
import { GRAPHQL_RESERVE_POINTS, RateBudget, resourceOfUrl } from "./rate-budget.js";
import type { ErrorCategory } from "./types.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * agents-brain-community#589: a GitHub App installation token lasts one hour.
 * A client built once per sync kept the token it started with, so a sync that
 * began close to the token's expiry got 401 halfway (hourly, always at the
 * same minute). A source is asked for the token on every request, and after a
 * 401 it is told to drop that token so the request is retried once with a
 * fresh one.
 */
export interface TokenSource {
  get(): Promise<string>;
  /** Drops the cached token; the next get() exchanges a new one. */
  invalidate(rejected: string): void;
}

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
  /** #311: set when the issue is a sub-issue. */
  parent_issue_url?: string | null;
  /** #311: total > 0 when the issue is a parent. */
  sub_issues_summary?: { total?: number; completed?: number } | null;
  /** paperclip#384: native issue dependencies (blocked_by/blocking counts). */
  issue_dependencies_summary?: { blocked_by?: number; total_blocked_by?: number; blocking?: number; total_blocking?: number } | null;
}

/** paperclip#416: what the database scan reads of a pull request. */
export interface GitHubRawPullRequest {
  title?: string;
  body?: string | null;
  state?: string;
  merged_at?: string | null;
  head?: { ref?: string };
}

export interface GitHubRawComment {
  id: number;
  body?: string | null;
  user?: GitHubRawUser | null;
  /** OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE... (GitHub REST). */
  author_association?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
}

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

/**
 * paperclip#435: one card of the board as the REST Projects v2 API returns it.
 * Issue cards carry their content; pull requests and drafts only count.
 */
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

interface BoardSnapshot {
  items: BoardItem[];
  byNode: Map<string, BoardItem>;
  byItem: Map<string, BoardItem>;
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

/** A short name of a request for the usage report: method and path without ids. */
export function operationOf(method: string, url: string, base: string): string {
  const path = (url.startsWith(base) ? url.slice(base.length) : url).split("?")[0] ?? url;
  const template = path
    .replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/:repo")
    .replace(/^\/(orgs|users|organizations)\/[^/]+\/projectsV2\/\d+/, "/projects/:owner/:n")
    .replace(/\/\d+(?=\/|$)/g, "/:n");
  return `${method} ${template}`;
}

/** A short name of a GraphQL document: its operation name, else its first root field. */
export function graphqlOperationOf(query: string): string {
  const named = /^\s*(query|mutation)\s+(\w+)/.exec(query);
  if (named) return `graphql ${named[1]} ${named[2]}`;
  const kind = /^\s*mutation\b/.test(query) ? "mutation" : "query";
  const root = /\{\s*(\w+)/.exec(query)?.[1] ?? "anonymous";
  return `graphql ${kind} ${root}`;
}

function isMutation(query: string): boolean {
  return /^\s*mutation\b/.test(query);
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
    token: string | TokenSource,
    private readonly fetchImpl: FetchLike,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
    /** paperclip#435: refusals, remaining points and usage, shared by the clients of one connector. */
    readonly budget: RateBudget = new RateBudget(),
  ) {
    this.base = apiBaseUrl.replace(/\/+$/, "");
    this.tokens = typeof token === "string" ? { get: async () => token, invalidate: () => {} } : token;
    this.refreshable = typeof token !== "string";
  }

  private readonly tokens: TokenSource;
  /** Only a refreshable source (App auth) retries a 401; a fixed token cannot change. */
  private readonly refreshable: boolean;

  /**
   * paperclip#435: whether an optional GraphQL read may run now: GraphQL is not
   * in a refusal backoff and its remaining points are above the reserve kept
   * for column moves. Sweeps that need GraphQL ask before they start.
   */
  graphqlReadAllowed(reserve = GRAPHQL_RESERVE_POINTS): boolean {
    return this.budget.blockedFor("graphql") === 0 && !this.budget.belowReserve("graphql", reserve);
  }

  private refusedError(resource: string, waitSeconds: number, detail: string): GitHubError {
    return new GitHubError("provider_rate_limited", `GitHub ${resource} rate limit: ${detail}; waiting ${waitSeconds}s before calling it again`, null, waitSeconds);
  }

  /**
   * ControleOnline fork (#266): the host's plugin fetch never follows
   * redirects (SSRF guard), so a renamed or transferred repository answers
   * 301 (GET) or 307/308 (any method) and every read of its old name failed.
   * Follow the Location here, only to the same API origin and at most
   * MAX_REDIRECTS times; each hop goes back through the host's guarded fetch.
   */
  private async send(method: string, url: string, body?: unknown, operation?: string): Promise<Response> {
    // paperclip#435: while GitHub's refusal lasts, do not knock again.
    const resource = resourceOfUrl(url);
    const label = operation ?? operationOf(method, url, this.base);
    const blocked = this.budget.blockedFor(resource);
    if (blocked > 0) {
      this.budget.record(resource, label, 0, true);
      throw this.refusedError(resource, Math.ceil(blocked / 1000), "refused earlier");
    }
    let target = url;
    for (let hops = 0; ; hops += 1) {
      const response = await this.sendWithRetry(method, target, body, label);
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

  private async sendWithRetry(method: string, url: string, body: unknown, label: string): Promise<Response> {
    let reauthenticated = false;
    for (let retries = 0; ; retries += 1) {
      const canRetry = method === "GET" && retries < MAX_TRANSIENT_READ_RETRIES;
      let response: Response;
      let token: string;
      try {
        token = await this.tokens.get();
      } catch (error) {
        if (error instanceof GitHubError) throw error;
        throw new GitHubError("provider_auth", `Paperclip could not get a GitHub token: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        response = await this.sendOnce(method, url, token, body);
        const resource = resourceOfUrl(url);
        this.budget.observe(response.headers, resource);
        this.budget.record(resource, label);
      } catch (error) {
        if (canRetry && error instanceof GitHubError && error.category === "provider_request") {
          await this.sleep(TRANSIENT_RETRY_BASE_MS * 2 ** retries);
          continue;
        }
        throw error;
      }
      // #589: GitHub refuses a 401 request before acting on it, so any method
      // is safe to send again, once, with a newly exchanged token.
      if (response.status === 401 && this.refreshable && !reauthenticated) {
        reauthenticated = true;
        this.tokens.invalidate(token);
        retries -= 1;
        continue;
      }
      if (canRetry && response.status >= 500) {
        await this.sleep(TRANSIENT_RETRY_BASE_MS * 2 ** retries);
        continue;
      }
      return response;
    }
  }

  private async sendOnce(method: string, url: string, token: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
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

  /**
   * paperclip#435: how long GitHub asked to wait, from retry-after, else from
   * x-ratelimit-reset when the remaining is 0; null = not said.
   */
  private waitOf(response: Response): number | null {
    const retryAfter = Number(response.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter;
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    if (response.headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0) {
      return Math.max(1, Math.ceil(reset - this.budget.nowMs() / 1000));
    }
    return null;
  }

  private async check(method: string, url: string, response: Response): Promise<Response> {
    const path = url.replace(this.base, "").split("?")[0];
    // paperclip#435: a secondary (or installation) limit answers 403 with the
    // remaining above 0 and says so only in the body. It used to be taken for
    // rejected credentials (provider_auth), which also dropped the token.
    let limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
    let detail = "";
    if (!limited && response.status === 403) {
      detail = await response.clone().text().catch(() => "");
      limited = /rate limit/i.test(detail);
    }
    if (limited) {
      const resource = resourceOfUrl(url);
      const seconds = this.budget.refuse(resource, this.waitOf(response));
      const error = this.refusedError(resource, seconds, `${method} ${path} answered ${response.status}`);
      throw new GitHubError(error.category, error.message, response.status, seconds);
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

  /** #311: creates an issue (the parent of a package). */
  async createIssue(repository: string, input: { title: string; body: string; labels?: string[] }): Promise<GitHubRawIssue> {
    return this.request<GitHubRawIssue>("POST", `${repoPath(repository)}/issues`, { title: input.title, body: input.body, ...(input.labels?.length ? { labels: input.labels } : {}) });
  }

  /** #311: attaches an issue (REST id, not the number) as a sub-issue of the parent; it may live in another repository of the owner. */
  async addSubIssue(repository: string, parentNumber: number, childId: number): Promise<void> {
    await this.request("POST", `${repoPath(repository)}/issues/${parentNumber}/sub_issues`, { sub_issue_id: childId });
  }

  /**
   * #311: one page of the issue search (open issues of the owner). The webhook
   * path uses it to find the evident siblings of a loose issue without listing
   * every repository.
   */
  async searchIssues(query: string, limit = 100): Promise<GitHubRawIssue[]> {
    const params = new URLSearchParams({ q: query, per_page: String(Math.min(100, limit)) });
    const result = await this.request<{ items?: GitHubRawIssue[] }>("GET", `/search/issues?${params.toString()}`);
    return (result?.items ?? []).filter((issue) => !issue.pull_request);
  }

  /**
   * agents-brain-community#696: one page of merged pull requests from the
   * issue search (the query carries `is:pr is:merged merged:>=...`). Pull
   * requests are kept, unlike searchIssues.
   */
  async searchPullRequests(query: string, limit = 100): Promise<GitHubRawIssue[]> {
    const params = new URLSearchParams({ q: query, per_page: String(Math.min(100, limit)), sort: "updated", order: "desc" });
    const result = await this.request<{ items?: GitHubRawIssue[] }>("GET", `/search/issues?${params.toString()}`);
    return (result?.items ?? []).filter((issue) => Boolean(issue.pull_request));
  }

  /** paperclip#416: a pull request with its branch; null when it does not exist. */
  async pullRequest(repository: string, number: number): Promise<GitHubRawPullRequest | null> {
    try {
      return await this.request<GitHubRawPullRequest>("GET", `${repoPath(repository)}/pulls/${number}`);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return null;
      throw error;
    }
  }

  /** paperclip#416: changed files of a pull request, with their patches. */
  async pullRequestFiles(repository: string, number: number, limit = 1000): Promise<PullRequestFile[]> {
    return this.paginate<PullRequestFile>(`${repoPath(repository)}/pulls/${number}/files?per_page=100`, limit);
  }

  /** #311: the sub-issues of a parent. */
  async listSubIssues(repository: string, number: number, limit = 100): Promise<GitHubRawIssue[]> {
    return this.paginate<GitHubRawIssue>(`${repoPath(repository)}/issues/${number}/sub_issues?per_page=100`, limit);
  }

  /** paperclip#384: the issues this one is natively blocked by. */
  async listBlockedBy(repository: string, number: number, limit = 100): Promise<GitHubRawIssue[]> {
    return this.paginate<GitHubRawIssue>(`${repoPath(repository)}/issues/${number}/dependencies/blocked_by?per_page=100`, limit);
  }

  /** paperclip#384: marks the issue as blocked by another (REST id, not the number); it may live in another repository of the owner. */
  async addBlockedBy(repository: string, number: number, blockerId: number): Promise<void> {
    await this.request("POST", `${repoPath(repository)}/issues/${number}/dependencies/blocked_by`, { issue_id: blockerId });
  }

  async closeIssue(repository: string, number: number): Promise<void> {
    await this.request("PATCH", `${repoPath(repository)}/issues/${number}`, { state: "closed", state_reason: "completed" });
  }

  /**
   * paperclip#435: a GraphQL call. Reads are optional by default: below the
   * reserve (GRAPHQL_RESERVE_POINTS) or during a refusal they are not sent, so
   * the points left go to column moves. Each query also asks for its own
   * rateLimit { cost remaining }, which feeds the usage report. A RATE_LIMITED
   * answer (HTTP 200 with errors) backs GraphQL off until the reset.
   */
  async graphql<T>(query: string, variables: Record<string, unknown>, options: { essential?: boolean } = {}): Promise<T> {
    const mutation = isMutation(query);
    const essential = options.essential ?? mutation;
    const operation = graphqlOperationOf(query);
    if (!essential && this.budget.belowReserve("graphql", GRAPHQL_RESERVE_POINTS)) {
      const state = this.budget.state("graphql");
      this.budget.record("graphql", operation, 0, true);
      const wait = state?.resetAt ? Math.max(1, Math.ceil(state.resetAt - this.budget.nowMs() / 1000)) : 60;
      throw new GitHubError("provider_rate_limited", `GitHub graphql budget below the reserve of ${GRAPHQL_RESERVE_POINTS} points (${state?.remaining ?? "?"} left): ${operation} skipped, the rest is kept for column moves`, null, wait);
    }
    const measured = mutation || !/^\s*query\b/.test(query) ? query : query.replace(/\}\s*$/, " rateLimit { cost remaining resetAt limit } }");
    const response = await this.send("POST", graphqlUrl(this.base), { query: measured, variables }, operation);
    const result = await this.json<{ data?: T & { rateLimit?: { cost?: number; remaining?: number; resetAt?: string; limit?: number } }; errors?: Array<{ type?: string; message?: string }> }>(response, "graphql");
    if (result?.errors?.length) {
      const limited = result.errors.some((e) => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message ?? ""));
      const message = result.errors.map((e) => e.message ?? "unknown").join("; ");
      if (limited) {
        const seconds = this.budget.refuse("graphql", this.waitOf(response));
        throw new GitHubError("provider_rate_limited", `GitHub graphql rate limit: ${message}; waiting ${seconds}s before calling it again`, response.status, seconds);
      }
      throw new GitHubError("provider_payload", `GitHub GraphQL error: ${message}`);
    }
    if (!result?.data) throw new GitHubError("provider_payload", "GitHub GraphQL response has no data");
    const rate = result.data.rateLimit;
    if (rate) {
      this.budget.observeGraphql(rate);
      // send() counted the call as 1; the query's real cost replaces it.
      if (typeof rate.cost === "number") this.budget.addCost("graphql", operation, rate.cost - 1);
      delete result.data.rateLimit;
    }
    return result.data;
  }

  async issueByNodeId(nodeId: string): Promise<{ repository: string; number: number } | null> {
    const data = await this.graphql<{ node?: { number?: number; repository?: { nameWithOwner?: string } } | null }>(
      "query($id: ID!) { node(id: $id) { ... on Issue { number repository { nameWithOwner } } } }",
      { id: nodeId },
      // paperclip#435: a project-item webhook needs it to hand the card off (1 point).
      { essential: true },
    );
    const node = data.node;
    return node?.number && node.repository?.nameWithOwner ? { repository: node.repository.nameWithOwner, number: node.number } : null;
  }

  /**
   * paperclip#435: the column of these issues on the board, from the REST
   * board snapshot (no GraphQL). Issues not on the board are absent.
   */
  async projectStates(nodeIds: string[], project: BoardProject): Promise<Map<string, ProjectItemState>> {
    const out = new Map<string, ProjectItemState>();
    if (nodeIds.length === 0) return out;
    const board = await this.boardSnapshot(project);
    for (const id of nodeIds) {
      const item = board.byNode.get(id);
      if (item) out.set(id, { itemId: item.itemId, column: item.column });
    }
    return out;
  }

  /**
   * CON-1778 (ui-ppc#144): who set the card's current status value on the
   * project. GitHub keeps the last writer as the value's creator: a person
   * dragging the card shows as a User, the orchestrator App as a Bot. Null
   * when the issue is not on the project or the value has no column.
   */
  async projectStatusSetter(nodeId: string, project: { owner: string; number: number; statusField: string }): Promise<{ column: string; login: string | null; isBot: boolean } | null> {
    const data = await this.graphql<{ node?: { projectItems?: { nodes?: Array<{ project?: { number?: number; owner?: { login?: string } }; fieldValueByName?: { name?: string; creator?: { __typename?: string; login?: string } | null } | null }> } } | null }>(
      `query statusSetter($id: ID!, $field: String!) { node(id: $id) { ... on Issue { projectItems(first: 5) { nodes { project { number owner { ... on Organization { login } ... on User { login } } } fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name creator { __typename login } } } } } } } }`,
      { id: nodeId, field: project.statusField },
    );
    const item = data.node?.projectItems?.nodes?.find((candidate) =>
      candidate.project?.number === project.number && (candidate.project.owner?.login ?? "").toLowerCase() === project.owner.toLowerCase());
    const value = item?.fieldValueByName;
    if (!value?.name) return null;
    return { column: value.name, login: value.creator?.login ?? null, isBot: value.creator?.__typename === "Bot" };
  }

  /**
   * paperclip#399 (CON-1818): the last status change of the issue's card on
   * this project: who set it and the column it came from. GitHub's built-in
   * workflows ("Item closed" -> Done) show up as github-project-automation.
   */
  async projectStatusHistory(nodeId: string, project: { number: number }): Promise<{ previous: string | null; column: string | null; login: string | null } | null> {
    const data = await this.graphql<{ node?: { timelineItems?: { nodes?: Array<{ project?: { number?: number } | null; previousStatus?: string | null; status?: string | null; actor?: { login?: string } | null }> } } | null }>(
      `query statusHistory($id: ID!) { node(id: $id) { ... on Issue { timelineItems(last: 20, itemTypes: [PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]) { nodes { ... on ProjectV2ItemStatusChangedEvent { project { number } previousStatus status actor { login } } } } } } }`,
      { id: nodeId },
    );
    const events = (data.node?.timelineItems?.nodes ?? []).filter((e) => !e.project?.number || e.project.number === project.number);
    const last = events[events.length - 1];
    if (!last) return null;
    return { previous: last.previousStatus ?? null, column: last.status ?? null, login: last.actor?.login ?? null };
  }

  /**
   * Every issue card of the project, keyed by issue node id (#280).
   * paperclip#435: read from the REST board snapshot, not GraphQL.
   */
  async projectBoardStates(project: BoardProject): Promise<Map<string, ProjectItemState>> {
    const out = new Map<string, ProjectItemState>();
    for (const item of (await this.boardSnapshot(project)).items) {
      if (item.isIssue && item.nodeId) out.set(item.nodeId, { itemId: item.itemId, column: item.column });
    }
    return out;
  }

  /** paperclip#435: every card of the project (REST), issues with their content. */
  async projectBoardItems(project: BoardProject): Promise<BoardItem[]> {
    return (await this.boardSnapshot(project)).items;
  }

  private boards = new Map<string, Promise<BoardSnapshot>>();
  private fieldLists = new Map<string, Promise<RestProjectField[]>>();

  private projectRoot(project: BoardProject): string {
    const kind = project.ownerType === "user" ? "users" : "orgs";
    return `/${kind}/${encodeURIComponent(project.owner)}/projectsV2/${project.number}`;
  }

  private projectKey(project: BoardProject): string {
    return `${project.ownerType}:${project.owner.toLowerCase()}#${project.number}:${project.statusField.toLowerCase()}`;
  }

  private notFound(project: BoardProject, error: unknown): unknown {
    if (error instanceof GitHubError && error.status === 404) {
      return new GitHubError("config_invalid", `GitHub project ${project.owner}#${project.number} was not found`, 404);
    }
    return error;
  }

  /** The fields of the project (REST), read once per client. */
  private projectFields(project: BoardProject): Promise<RestProjectField[]> {
    const key = this.projectKey(project);
    let pending = this.fieldLists.get(key);
    if (!pending) {
      pending = this.paginate<RestProjectField>(`${this.projectRoot(project)}/fields?per_page=100`, 1000).catch((error: unknown) => {
        this.fieldLists.delete(key);
        throw this.notFound(project, error);
      });
      this.fieldLists.set(key, pending);
    }
    return pending;
  }

  private async statusFieldOf(project: BoardProject): Promise<RestProjectField> {
    const wanted = project.statusField.trim().toLowerCase();
    const field = (await this.projectFields(project)).find((f) => (textOf(f.name) ?? "").trim().toLowerCase() === wanted);
    if (!field?.id) throw new GitHubError("config_invalid", `GitHub project ${project.owner}#${project.number} has no field "${project.statusField}"`);
    return field;
  }

  /**
   * paperclip#435: the whole board over REST (GET .../projectsV2/N/items,
   * 100 per page, following the Link header), read once per client: the sync
   * builds one client per pass, so every lookup of the pass reuses it. Only
   * the status and parent fields are asked for; labels, title, author and
   * state come with the issue content. Column moves made through this client
   * update the snapshot, so it never contradicts what the plugin just did.
   * No page cap: the board passed 2,000 items (2026-12-24, ui-ppc#116).
   */
  private boardSnapshot(project: BoardProject): Promise<BoardSnapshot> {
    const key = this.projectKey(project);
    let pending = this.boards.get(key);
    if (!pending) {
      pending = this.loadBoard(project).catch((error: unknown) => {
        this.boards.delete(key);
        throw this.notFound(project, error);
      });
      this.boards.set(key, pending);
    }
    return pending;
  }

  private async loadBoard(project: BoardProject): Promise<BoardSnapshot> {
    const status = await this.statusFieldOf(project);
    const parentField = (await this.projectFields(project)).find((f) => f.data_type === "parent_issue");
    const fieldIds = [status.id, parentField?.id].filter((id) => id !== undefined && id !== null).join(",");
    const raw = await this.paginate<RestProjectItem>(`${this.projectRoot(project)}/items?per_page=100&fields=${encodeURIComponent(fieldIds)}`, 100_000);
    const items: BoardItem[] = [];
    for (const entry of raw) {
      if (!entry.node_id) continue;
      const fields = entry.fields ?? [];
      const statusValue = fields.find((f) => String(f.id) === String(status.id))?.value as { name?: string | { raw?: string } } | null | undefined;
      const parentValue = parentField ? fields.find((f) => String(f.id) === String(parentField.id))?.value as { node_id?: string; number?: number; state?: string; repository_url?: string } | null | undefined : null;
      const content = entry.content ?? null;
      const isIssue = entry.content_type === "Issue" && Boolean(content?.node_id);
      const parentRepo = repositoryFromUrl(parentValue?.repository_url);
      items.push({
        itemId: entry.node_id,
        column: textOf(statusValue?.name) ?? null,
        isIssue,
        nodeId: content?.node_id ?? null,
        number: content?.number ?? null,
        repository: repositoryFromUrl(content?.repository_url),
        state: (content?.state ?? "").toLowerCase(),
        title: content?.title ?? "",
        createdAt: content?.created_at ?? "",
        labels: (content?.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
        author: content?.user?.login ? { login: content.user.login, isBot: content.user.type === "Bot" } : null,
        parent: parentValue?.node_id && parentValue.number && parentRepo
          ? { nodeId: parentValue.node_id, number: parentValue.number, repository: parentRepo, state: (parentValue.state ?? "").toLowerCase() }
          : null,
      });
    }
    const byNode = new Map<string, BoardItem>();
    const byItem = new Map<string, BoardItem>();
    for (const item of items) {
      if (item.isIssue && item.nodeId) byNode.set(item.nodeId, item);
      byItem.set(item.itemId, item);
    }
    return { items, byNode, byItem };
  }

  /** Snapshots already read by this client (a pending read is left alone). */
  private async loadedBoards(): Promise<BoardSnapshot[]> {
    const out: BoardSnapshot[] = [];
    for (const pending of this.boards.values()) {
      const board = await pending.catch(() => null);
      if (board) out.push(board);
    }
    return out;
  }

  /**
   * The project and status field node ids with the column options, for the
   * GraphQL column move. paperclip#435: read over REST (project + fields).
   */
  async projectMeta(project: BoardProject): Promise<ProjectMeta> {
    let projectNode: { node_id?: string } | undefined;
    try {
      projectNode = await this.request<{ node_id?: string }>("GET", this.projectRoot(project));
    } catch (error) {
      throw this.notFound(project, error);
    }
    const field = await this.statusFieldOf(project).catch(() => null);
    if (!projectNode?.node_id || !field?.node_id) throw new GitHubError("config_invalid", `GitHub project ${project.owner}#${project.number} or its field "${project.statusField}" was not found`);
    const options = (field.options ?? []).flatMap((o) => (o.id && textOf(o.name) ? [{ id: o.id, name: textOf(o.name) as string }] : []));
    return { projectId: projectNode.node_id, fieldId: field.node_id, options };
  }

  /** Adds an issue (by node id) to a Projects v2 board; returns the item id. */
  async addProjectItem(projectId: string, contentId: string): Promise<string> {
    const data = await this.graphql<{ addProjectV2ItemById?: { item?: { id?: string } | null } | null }>(
      "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
      { project: projectId, content: contentId },
    );
    const itemId = data.addProjectV2ItemById?.item?.id;
    if (!itemId) throw new GitHubError("provider_payload", "GitHub addProjectV2ItemById returned no item id");
    // paperclip#435: the snapshot learns the new card (no column yet).
    for (const board of await this.loadedBoards()) {
      if (board.byNode.has(contentId)) continue;
      const item: BoardItem = { itemId, column: null, isIssue: true, nodeId: contentId, number: null, repository: null, state: "open", title: "", createdAt: "", labels: [], author: null, parent: null };
      board.items.push(item);
      board.byNode.set(contentId, item);
      board.byItem.set(itemId, item);
    }
    return itemId;
  }

  async setProjectColumn(meta: ProjectMeta, itemId: string, optionId: string): Promise<void> {
    await this.graphql(
      "mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }",
      { project: meta.projectId, item: itemId, field: meta.fieldId, option: optionId },
    );
    // paperclip#435: the snapshot follows the move this client just made.
    const column = meta.options.find((o) => o.id === optionId)?.name;
    if (column === undefined) return;
    for (const board of await this.loadedBoards()) {
      const item = board.byItem.get(itemId);
      if (item) item.column = column;
    }
  }
}
