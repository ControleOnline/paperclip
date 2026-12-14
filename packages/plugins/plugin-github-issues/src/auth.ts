import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { GitHubConnectorConfig } from "./config.js";
import { GitHubClient, GitHubError, type FetchLike } from "./github-client.js";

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

export async function resolveToken(ctx: Ctx, companyId: string, config: GitHubConnectorConfig): Promise<string> {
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

export async function createGitHubClient(ctx: Ctx, companyId: string, config: GitHubConnectorConfig, fetchImpl: FetchLike): Promise<GitHubClient> {
  return new GitHubClient(config.apiBaseUrl, await resolveToken(ctx, companyId, config), fetchImpl);
}
