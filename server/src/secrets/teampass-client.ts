import { SecretProviderClientError, type SecretProviderClientErrorCode } from "./types.js";

/**
 * Minimal TeamPass 3 REST client (ControleOnline fork #89).
 *
 * TeamPass exposes its API under `<base>/api/index.php/<controller>/<action>`.
 * `POST authorize` trades login, password and API key for a short-lived JWT;
 * every other call sends it as a bearer token. Error messages built here never
 * carry credentials or secret values.
 */

export type TeamPassFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface TeamPassCredentials {
  baseUrl: string;
  login: string;
  password: string;
  apiKey: string;
}

export interface TeamPassFolder {
  id: number;
  title: string;
  path: string;
  depth: number;
}

export interface TeamPassItem {
  id: number;
  label: string;
  password: string;
  description: string;
  folderId: number;
}

export interface TeamPassItemWrite {
  folderId: number;
  label: string;
  password: string;
  description: string;
  login?: string;
  url?: string;
  tags?: string;
}

const REQUEST_TIMEOUT_MS = 15_000;
// TeamPass API tokens are short-lived (the instance setting defaults to a few
// minutes). Reuse one briefly and re-authorize once on a 401.
const TOKEN_REUSE_MS = 45_000;

type CachedToken = { token: string; expiresAt: number };

const tokenCache = new Map<string, CachedToken>();

export function clearTeamPassTokenCache() {
  tokenCache.clear();
}

function tokenCacheKey(credentials: TeamPassCredentials) {
  // A changed password or API key only matters once the reused token expires,
  // so the key carries no credential material.
  return `${credentials.baseUrl}\u0000${credentials.login}`;
}

function statusToCode(status: number): SecretProviderClientErrorCode {
  if (status === 401 || status === 403) return "access_denied";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "throttled";
  if (status === 400 || status === 422) return "invalid_request";
  if (status >= 500) return "provider_unavailable";
  return "provider_error";
}

function safeErrorText(body: unknown): string | null {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    return ((body as { error: string }).error).slice(0, 300);
  }
  if (body && typeof body === "object" && typeof (body as { error_message?: unknown }).error_message === "string") {
    return ((body as { error_message: string }).error_message).slice(0, 300);
  }
  return null;
}

export function teamPassError(
  code: SecretProviderClientErrorCode,
  operation: string,
  message: string,
  extra: { status?: number; rawMessage?: string | null; cause?: unknown } = {},
) {
  return new SecretProviderClientError({
    code,
    provider: "teampass",
    operation,
    message,
    status: extra.status,
    rawMessage: extra.rawMessage ?? null,
    cause: extra.cause,
  });
}

function flattenFolders(
  nodes: unknown,
  parentPath: string,
  depth: number,
  out: TeamPassFolder[],
) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const record = node as Record<string, unknown>;
    const id = Number(record.id);
    const title = typeof record.title === "string" ? record.title : String(record.title ?? "");
    if (!Number.isInteger(id) || id <= 0) continue;
    const path = parentPath ? `${parentPath} / ${title}` : title;
    if (record.isVisible !== false) out.push({ id, title, path, depth });
    flattenFolders(record.childrens ?? record.children, path, depth + 1, out);
  }
}

export function createTeamPassClient(credentials: TeamPassCredentials, fetchImpl: TeamPassFetch = fetch) {
  const apiBase = `${credentials.baseUrl.replace(/\/+$/, "")}/api/index.php`;

  async function send(
    operation: string,
    method: string,
    path: string,
    options: { query?: Record<string, string | number>; body?: Record<string, unknown>; token?: string } = {},
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL(`${apiBase}/${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.body) headers["Content-Type"] = "application/json";
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (cause) {
      throw teamPassError("provider_unavailable", operation, "TeamPass did not answer. Check the URL and that the server is up.", { cause });
    }
    const text = await response.text();
    let body: unknown = null;
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: response.status, body };
  }

  async function authorize(force = false): Promise<string> {
    const key = tokenCacheKey(credentials);
    const cached = tokenCache.get(key);
    if (!force && cached && cached.expiresAt > Date.now()) return cached.token;
    const { status, body } = await send("authorize", "POST", "authorize", {
      body: { login: credentials.login, password: credentials.password, apikey: credentials.apiKey },
    });
    const token = body && typeof body === "object" ? (body as { token?: unknown }).token : null;
    if (status !== 200 || typeof token !== "string" || !token) {
      tokenCache.delete(key);
      const raw = safeErrorText(body);
      if (status === 404 && raw && /api usage is not allowed/i.test(raw)) {
        throw teamPassError("provider_unavailable", "authorize", "The TeamPass API is turned off. Enable it in TeamPass settings (API).", { status: 503, rawMessage: raw });
      }
      throw teamPassError(
        status === 200 ? "provider_error" : statusToCode(status === 400 ? 401 : status),
        "authorize",
        "TeamPass refused the login. Check the service user, its password and the API key.",
        { rawMessage: raw },
      );
    }
    tokenCache.set(key, { token, expiresAt: Date.now() + TOKEN_REUSE_MS });
    return token;
  }

  async function call(
    operation: string,
    method: string,
    path: string,
    options: { query?: Record<string, string | number>; body?: Record<string, unknown> } = {},
  ): Promise<unknown> {
    let token = await authorize();
    let result = await send(operation, method, path, { ...options, token });
    if (result.status === 401) {
      token = await authorize(true);
      result = await send(operation, method, path, { ...options, token });
    }
    if (result.status === 204) return null;
    if (result.status < 200 || result.status >= 300) {
      const raw = safeErrorText(result.body);
      throw teamPassError(statusToCode(result.status), operation, `TeamPass ${operation} failed (HTTP ${result.status}).`, {
        rawMessage: raw,
      });
    }
    const body = result.body;
    if (body && typeof body === "object" && (body as { error?: unknown }).error === true) {
      const raw = safeErrorText(body);
      throw teamPassError(
        raw && /duplicate/i.test(raw) ? "conflict" : "provider_error",
        operation,
        `TeamPass ${operation} failed.`,
        { rawMessage: raw },
      );
    }
    return body;
  }

  return {
    authorize,

    async listFolders(): Promise<TeamPassFolder[]> {
      const body = await call("folder.list", "GET", "folder/listFolders");
      const folders: TeamPassFolder[] = [];
      flattenFolders(body, "", 0, folders);
      return folders;
    },

    async getItem(id: number): Promise<TeamPassItem> {
      const body = await call("item.get", "GET", "item/get", { query: { id } });
      const row = Array.isArray(body) ? body[0] : body;
      if (!row || typeof row !== "object") {
        throw teamPassError("not_found", "item.get", "The TeamPass item was not found or the service user cannot read it.");
      }
      const record = row as Record<string, unknown>;
      return {
        id: Number(record.id),
        label: String(record.label ?? ""),
        password: typeof record.pwd === "string" ? record.pwd : String(record.pwd ?? ""),
        description: String(record.description ?? ""),
        folderId: Number(record.id_tree ?? 0),
      };
    },

    async createItem(item: TeamPassItemWrite): Promise<number> {
      const body = await call("item.create", "POST", "item/create", {
        body: {
          folder_id: item.folderId,
          label: item.label,
          password: item.password,
          description: item.description,
          login: item.login ?? "",
          email: "",
          url: item.url ?? "",
          tags: item.tags ?? "",
          anyone_can_modify: 0,
          icon: "",
        },
      });
      const newId = body && typeof body === "object" ? Number((body as { newId?: unknown }).newId) : NaN;
      if (!Number.isInteger(newId) || newId <= 0) {
        throw teamPassError("provider_error", "item.create", "TeamPass did not return the new item id.");
      }
      return newId;
    },

    async updateItem(id: number, fields: Partial<Omit<TeamPassItemWrite, "folderId">> & { folderId?: number }) {
      const body: Record<string, unknown> = { id };
      if (fields.label !== undefined) body.label = fields.label;
      if (fields.password !== undefined) body.password = fields.password;
      if (fields.description !== undefined) body.description = fields.description;
      if (fields.folderId !== undefined) body.folder_id = fields.folderId;
      await call("item.update", "POST", "item/update", { body });
    },

    async deleteItem(id: number) {
      await call("item.delete", "DELETE", "item/delete", { query: { id } });
    },

    /** Installed TeamPass version, or null when the server does not tell. */
    async detectVersion(): Promise<string | null> {
      // The API does not report the version; the login page links its static
      // assets with `?v=<TP_VERSION>.<TP_VERSION_MINOR>`.
      try {
        const response = await fetchImpl(`${credentials.baseUrl.replace(/\/+$/, "")}/index.php`, {
          method: "GET",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const html = await response.text();
        const match = /[?&]v=(\d+\.\d+\.\d+(?:\.\d+)?)["'&]/.exec(html);
        return match ? match[1] : null;
      } catch {
        return null;
      }
    },
  };
}

export type TeamPassClient = ReturnType<typeof createTeamPassClient>;

/** Compares dotted numeric versions; returns >0 when a is newer than b. */
export function compareTeamPassVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface TeamPassRelease {
  version: string;
  url: string;
  notes: string;
  publishedAt: string | null;
}

const RELEASE_CACHE_MS = 60 * 60_000;
let releaseCache: { release: TeamPassRelease; expiresAt: number } | null = null;

export function clearTeamPassReleaseCache() {
  releaseCache = null;
}

/** Latest stable TeamPass release published on GitHub (nilsteampassnet/TeamPass). */
export async function fetchLatestTeamPassRelease(fetchImpl: TeamPassFetch = fetch): Promise<TeamPassRelease | null> {
  if (releaseCache && releaseCache.expiresAt > Date.now()) return releaseCache.release;
  try {
    const response = await fetchImpl("https://api.github.com/repos/nilsteampassnet/TeamPass/releases/latest", {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "paperclip-teampass-version-check" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown>;
    if (body.prerelease === true || body.draft === true) return null;
    const tag = String(body.tag_name ?? "").trim().replace(/^v/i, "");
    if (!/^\d+(\.\d+)+$/.test(tag)) return null;
    const release: TeamPassRelease = {
      version: tag,
      url: typeof body.html_url === "string" ? body.html_url : `https://github.com/nilsteampassnet/TeamPass/releases/tag/${tag}`,
      notes: typeof body.body === "string" ? body.body.slice(0, 8_000) : "",
      publishedAt: typeof body.published_at === "string" ? body.published_at : null,
    };
    releaseCache = { release, expiresAt: Date.now() + RELEASE_CACHE_MS };
    return release;
  } catch {
    return null;
  }
}
