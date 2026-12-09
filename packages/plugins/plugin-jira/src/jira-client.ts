import type { AdfNode } from "./adf.js";
import type { ErrorCategory } from "./types.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface JiraEndpoint {
  baseUrl: string;
  authorization: string;
  identityUrl: string | null;
}

export const ATLASSIAN_API = "https://api.atlassian.com";

export function basicEndpoint(siteUrl: string, email: string, apiToken: string): JiraEndpoint {
  return {
    baseUrl: siteUrl.replace(/\/+$/, ""),
    authorization: `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`,
    identityUrl: null,
  };
}

export function oauthEndpoint(cloudId: string, accessToken: string): JiraEndpoint {
  return {
    baseUrl: `${ATLASSIAN_API}/ex/jira/${encodeURIComponent(cloudId)}`,
    authorization: `Bearer ${accessToken}`,
    identityUrl: `${ATLASSIAN_API}/me`,
  };
}

export interface JiraRawIssue {
  id: string;
  key: string;
  self?: string;
  fields: Record<string, unknown>;
}

export interface JiraRawComment {
  id: string;
  self?: string;
  author?: { accountId?: string; displayName?: string; accountType?: string } | null;
  body?: unknown;
  created?: string;
  updated?: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  to?: { id?: string; name?: string };
}

export interface JiraRemoteLink {
  globalId: string;
  url: string;
  title: string;
}

export class JiraError extends Error {
  readonly category: ErrorCategory;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(category: ErrorCategory, message: string, status: number | null = null, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "JiraError";
    this.category = category;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const BASE_FIELDS = [
  "summary",
  "description",
  "status",
  "priority",
  "assignee",
  "labels",
  "issuelinks",
  "attachment",
  "updated",
  "created",
  "duedate",
  "issuetype",
  "components",
  "parent",
  "project",
];

const ERROR_DETAIL_MAX_CHARS = 500;

/**
 * ControleOnline fork (#82): the reason Jira gives for a rejected request
 * (`errorMessages` and the per-field `errors`), so a 400 says why.
 */
export async function jiraErrorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (!text) return "";
  let detail = text;
  try {
    const body = JSON.parse(text) as { errorMessages?: unknown; errors?: unknown };
    const parts: string[] = [];
    if (Array.isArray(body.errorMessages)) parts.push(...body.errorMessages.map(String));
    if (body.errors && typeof body.errors === "object") {
      for (const [field, message] of Object.entries(body.errors as Record<string, unknown>)) parts.push(`${field}: ${String(message)}`);
    }
    if (parts.length > 0) detail = parts.join("; ");
  } catch {
    // Not JSON: keep the raw text.
  }
  detail = detail.replace(/\s+/g, " ").trim();
  return detail.length > ERROR_DETAIL_MAX_CHARS ? `${detail.slice(0, ERROR_DETAIL_MAX_CHARS)}…` : detail;
}

/**
 * ControleOnline fork (#81): a read that fails to arrive (timeout, network) or
 * gets a 5xx is retried this many times, waiting TRANSIENT_RETRY_BASE_MS, then
 * twice that, so one slow response does not fail the whole sync cycle.
 */
export const MAX_TRANSIENT_READ_RETRIES = 2;
export const TRANSIENT_RETRY_BASE_MS = 500;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** POST endpoints that only read (the JQL search). */
const READ_ONLY_POSTS = ["/rest/api/3/search/jql"];

export class JiraClient {
  private readonly base: string;
  private readonly auth: string;

  constructor(
    private readonly endpoint: JiraEndpoint,
    private readonly fetchImpl: FetchLike,
    private readonly extraFields: string[] = [],
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {
    this.base = endpoint.baseUrl.replace(/\/+$/, "");
    this.auth = endpoint.authorization;
  }

  get fields(): string[] {
    return [...BASE_FIELDS, ...this.extraFields];
  }

  private async request<T>(method: string, path: string, body?: unknown, absolute = false): Promise<T> {
    const read = method === "GET" || (method === "POST" && READ_ONLY_POSTS.includes(path.split("?")[0] ?? path));
    for (let retries = 0; ; retries += 1) {
      const canRetry = read && retries < MAX_TRANSIENT_READ_RETRIES;
      try {
        return await this.requestOnce<T>(method, path, body, absolute);
      } catch (error) {
        if (canRetry && error instanceof JiraError && (error.category === "provider_request" || (error.status ?? 0) >= 500)) {
          await this.sleep(TRANSIENT_RETRY_BASE_MS * 2 ** retries);
          continue;
        }
        throw error;
      }
    }
  }

  private async requestOnce<T>(method: string, path: string, body: unknown, absolute: boolean): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(absolute ? path : `${this.base}${path}`, {
        method,
        headers: {
          Authorization: this.auth,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new JiraError("provider_request", `Jira request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new JiraError("provider_auth", `Jira rejected credentials (${response.status})`, response.status);
    }
    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after"));
      throw new JiraError("provider_rate_limited", "Jira rate limit reached", 429, Number.isFinite(retry) ? retry : null);
    }
    if (!response.ok) {
      const detail = await jiraErrorDetail(response);
      throw new JiraError("provider_status", `Jira ${method} ${path.split("?")[0]} returned ${response.status}${detail ? `: ${detail}` : ""}`, response.status);
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new JiraError("provider_payload", `Jira returned invalid JSON for ${path.split("?")[0]}`, response.status);
    }
  }

  async myself(): Promise<{ accountId: string; displayName: string }> {
    if (this.endpoint.identityUrl) {
      const me = await this.request<{ account_id?: string; name?: string }>("GET", this.endpoint.identityUrl, undefined, true);
      if (!me?.account_id) throw new JiraError("provider_payload", "Atlassian identity response has no account_id");
      return { accountId: me.account_id, displayName: me.name ?? "Paperclip" };
    }
    return this.request("GET", "/rest/api/3/myself");
  }

  async searchPage(jql: string, nextPageToken: string | null, maxResults = 50): Promise<{ issues: JiraRawIssue[]; nextPageToken: string | null }> {
    const result = await this.request<{ issues?: JiraRawIssue[]; nextPageToken?: string; isLast?: boolean }>("POST", "/rest/api/3/search/jql", {
      jql,
      maxResults,
      fields: this.fields,
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    if (!result || !Array.isArray(result.issues)) {
      throw new JiraError("provider_payload", "Jira search response has no issues array");
    }
    const token = result.isLast === false && result.nextPageToken ? result.nextPageToken : null;
    return { issues: result.issues, nextPageToken: token };
  }

  async searchAll(jql: string, limit = 500): Promise<JiraRawIssue[]> {
    const out: JiraRawIssue[] = [];
    let token: string | null = null;
    do {
      const page: { issues: JiraRawIssue[]; nextPageToken: string | null } = await this.searchPage(jql, token);
      out.push(...page.issues);
      token = page.nextPageToken;
    } while (token && out.length < limit);
    return out;
  }

  async getIssue(idOrKey: string): Promise<JiraRawIssue | null> {
    try {
      return await this.request<JiraRawIssue>("GET", `/rest/api/3/issue/${encodeURIComponent(idOrKey)}?fields=${this.fields.join(",")}`);
    } catch (error) {
      if (error instanceof JiraError && error.status === 404) return null;
      throw error;
    }
  }

  async listComments(idOrKey: string, startAt = 0, maxResults = 100): Promise<{ comments: JiraRawComment[]; total: number }> {
    const result = await this.request<{ comments?: JiraRawComment[]; total?: number }>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/comment?startAt=${startAt}&maxResults=${maxResults}&orderBy=created`,
    );
    return { comments: result?.comments ?? [], total: result?.total ?? 0 };
  }

  async listAllComments(idOrKey: string, limit = 500): Promise<JiraRawComment[]> {
    const out: JiraRawComment[] = [];
    let startAt = 0;
    for (;;) {
      const page = await this.listComments(idOrKey, startAt);
      out.push(...page.comments);
      startAt += page.comments.length;
      if (page.comments.length === 0 || startAt >= page.total || out.length >= limit) break;
    }
    return out;
  }

  async addComment(idOrKey: string, body: AdfNode, propertyKey?: string, propertyValue?: Record<string, unknown>): Promise<string> {
    const result = await this.request<{ id: string }>("POST", `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/comment`, {
      body,
      ...(propertyKey ? { properties: [{ key: propertyKey, value: propertyValue ?? {} }] } : {}),
    });
    return result.id;
  }

  async getTransitions(idOrKey: string): Promise<JiraTransition[]> {
    const result = await this.request<{ transitions?: JiraTransition[] }>("GET", `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/transitions`);
    return result?.transitions ?? [];
  }

  async transition(idOrKey: string, transitionId: string): Promise<void> {
    await this.request("POST", `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/transitions`, { transition: { id: transitionId } });
  }

  async upsertRemoteLink(idOrKey: string, link: JiraRemoteLink): Promise<void> {
    await this.request("POST", `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/remotelink`, {
      globalId: link.globalId,
      application: { type: "ai.paperclip", name: "Paperclip" },
      object: { url: link.url, title: link.title },
    });
  }
}
