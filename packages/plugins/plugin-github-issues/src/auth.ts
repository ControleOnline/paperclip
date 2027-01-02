import { createSign } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { GitHubConnectorConfig } from "./config.js";
import { GitHubClient, GitHubError, type FetchLike, type TokenSource } from "./github-client.js";
import type { RateBudget } from "./rate-budget.js";

type Ctx = Pick<PluginContext, "secrets" | "connections">;

/**
 * Resolved secrets, kept briefly in the worker. The host limits each plugin to
 * a few secret resolutions per minute, and every Paperclip issue event opens an
 * engine; without this a burst of issue updates used up the allowance and the
 * scheduled sync then failed to resolve its token.
 */
const SECRET_TTL_MS = 5 * 60_000;
const secretCache = new Map<string, { value: string; expiresAt: number }>();

export function clearSecretCache(): void {
  secretCache.clear();
  installationTokenCache.clear();
}

export async function resolveSecretCached(
  ctx: Pick<PluginContext, "secrets">,
  ref: Parameters<PluginContext["secrets"]["resolve"]>[0],
  options: { companyId: string; configPath: string },
  now: () => number = Date.now,
): Promise<string> {
  const key = `${options.companyId}:${options.configPath}:${JSON.stringify(ref)}`;
  const hit = secretCache.get(key);
  if (hit && hit.expiresAt > now()) return hit.value;
  const value = await ctx.secrets.resolve(ref, options);
  secretCache.set(key, { value, expiresAt: now() + SECRET_TTL_MS });
  return value;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * GitHub App auth: installation tokens last one hour. They are kept until five
 * minutes before they expire and then exchanged again with a fresh App JWT, so
 * the plugin reads and writes as the App (its own rate limit), not as a user.
 */
const INSTALLATION_REFRESH_MARGIN_MS = 5 * 60_000;
const installationTokenCache = new Map<string, { token: string; login: string | null; expiresAt: number }>();

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/** A short-lived (9 min) RS256 JWT that authenticates as the GitHub App itself. */
export function createAppJwt(appId: string, privateKeyPem: string, nowMs: number = Date.now()): string {
  const iat = Math.floor(nowMs / 1000) - 60; // tolerate clock drift
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + 600 - 60, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${base64url(signer.sign(normalizePem(privateKeyPem)))}`;
}

/** Secrets pasted in one line keep literal "\\n"; restore real line breaks. */
function normalizePem(pem: string): string {
  const trimmed = pem.trim();
  return trimmed.includes("\\n") && !trimmed.includes("\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
}

async function appRequest<T>(fetchImpl: FetchLike, url: string, jwt: string, method: "GET" | "POST"): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "paperclip-github-issues",
      },
    });
  } catch (error) {
    throw new GitHubError("provider_request", `GitHub App request failed: ${reason(error)}`);
  }
  const path = new URL(url).pathname;
  if (response.status === 401 || response.status === 403) {
    throw new GitHubError("provider_auth", `GitHub rejected the App credentials for ${method} ${path} (${response.status}); check the App ID and private key`, response.status);
  }
  if (response.status === 404) {
    throw new GitHubError("provider_auth", `GitHub App is not installed where expected (${method} ${path} returned 404)`, 404);
  }
  if (!response.ok) throw new GitHubError("provider_status", `GitHub App ${method} ${path} returned ${response.status}`, response.status);
  return (await response.json()) as T;
}

export interface InstallationToken {
  token: string;
  /** "<app-slug>[bot]", the login GitHub shows for comments made with the token. */
  login: string | null;
}

function installationCacheKey(companyId: string, config: GitHubConnectorConfig): string {
  const base = config.apiBaseUrl.replace(/\/+$/, "");
  return `${companyId}:${base}:${config.app.appId}:${config.app.installationId ?? config.owner}`;
}

/** Drops the cached installation token only if it is still the rejected one. */
export function invalidateInstallationToken(companyId: string, config: GitHubConnectorConfig, rejected: string): void {
  const key = installationCacheKey(companyId, config);
  if (installationTokenCache.get(key)?.token === rejected) installationTokenCache.delete(key);
}

export async function resolveInstallationToken(
  ctx: Pick<PluginContext, "secrets">,
  companyId: string,
  config: GitHubConnectorConfig,
  fetchImpl: FetchLike,
  now: () => number = Date.now,
): Promise<InstallationToken> {
  const { appId, installationId, privateKey } = config.app;
  if (!appId) throw new GitHubError("config_invalid", "appId is not configured");
  if (!privateKey) throw new GitHubError("config_invalid", "appPrivateKey is not configured");
  const base = config.apiBaseUrl.replace(/\/+$/, "");
  const key = installationCacheKey(companyId, config);
  const hit = installationTokenCache.get(key);
  if (hit && hit.expiresAt - INSTALLATION_REFRESH_MARGIN_MS > now()) return { token: hit.token, login: hit.login };

  let pem: string;
  try {
    pem = await resolveSecretCached(ctx, privateKey, { companyId, configPath: "appPrivateKey" }, now);
  } catch (error) {
    throw new GitHubError("provider_auth", `Paperclip could not resolve the GitHub App private key secret: ${reason(error)}`);
  }
  let jwt: string;
  try {
    jwt = createAppJwt(appId, pem, now());
  } catch (error) {
    throw new GitHubError("config_invalid", `The GitHub App private key is not a valid PEM key: ${reason(error)}`);
  }

  const app = await appRequest<{ slug?: string }>(fetchImpl, `${base}/app`, jwt, "GET");
  let id = installationId;
  if (!id) {
    const kind = config.project?.ownerType === "user" ? "users" : "orgs";
    const installation = await appRequest<{ id?: number }>(fetchImpl, `${base}/${kind}/${encodeURIComponent(config.owner)}/installation`, jwt, "GET");
    if (!installation.id) throw new GitHubError("provider_auth", `GitHub App is not installed on ${config.owner}`);
    id = String(installation.id);
  }
  const created = await appRequest<{ token?: string; expires_at?: string }>(fetchImpl, `${base}/app/installations/${id}/access_tokens`, jwt, "POST");
  if (!created.token) throw new GitHubError("provider_auth", "GitHub did not return an installation token");
  const expiresAt = created.expires_at ? Date.parse(created.expires_at) : now() + 60 * 60_000;
  const login = app.slug ? `${app.slug}[bot]` : null;
  installationTokenCache.set(key, { token: created.token, login, expiresAt: Number.isFinite(expiresAt) ? expiresAt : now() + 60 * 60_000 });
  return { token: created.token, login };
}

export async function resolveToken(ctx: Ctx, companyId: string, config: GitHubConnectorConfig, fetchImpl?: FetchLike): Promise<string> {
  if (config.authMode === "app") {
    if (!fetchImpl) throw new GitHubError("config_invalid", "app auth needs an HTTP client");
    return (await resolveInstallationToken(ctx, companyId, config, fetchImpl)).token;
  }
  if (config.authMode === "connection") {
    if (!config.connectionId) throw new GitHubError("config_invalid", "connectionId is not configured");
    try {
      return (await ctx.connections.getAccessToken(config.connectionId, { companyId })).accessToken;
    } catch (error) {
      throw new GitHubError("provider_auth", `Paperclip could not get a token for the GitHub connection: ${reason(error)}`);
    }
  }
  if (!config.token) throw new GitHubError("config_invalid", "token is not configured");
  try {
    return await resolveSecretCached(ctx, config.token, { companyId, configPath: "token" });
  } catch (error) {
    throw new GitHubError("provider_auth", `Paperclip could not resolve the token secret: ${reason(error)}`);
  }
}

/** paperclip#435: `budget` is the connector's shared rate budget (refusals, reserve, usage). */
export async function createGitHubClient(ctx: Ctx, companyId: string, config: GitHubConnectorConfig, fetchImpl: FetchLike, budget?: RateBudget): Promise<GitHubClient> {
  if (config.authMode === "app") {
    const { login } = await resolveInstallationToken(ctx, companyId, config, fetchImpl);
    // #589: a sync can outlive the token it started with; the client asks for
    // the token on every request (renewed 5 minutes before expiry) and drops
    // it after a 401.
    const tokens: TokenSource = {
      get: async () => (await resolveInstallationToken(ctx, companyId, config, fetchImpl)).token,
      invalidate: (rejected) => invalidateInstallationToken(companyId, config, rejected),
    };
    const client = new GitHubClient(config.apiBaseUrl, tokens, fetchImpl, undefined, budget);
    client.serviceLogin = login;
    return client;
  }
  return new GitHubClient(config.apiBaseUrl, await resolveToken(ctx, companyId, config, fetchImpl), fetchImpl, undefined, budget);
}
