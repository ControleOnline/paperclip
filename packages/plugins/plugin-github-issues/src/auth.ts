import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { GitHubConnectorConfig } from "./config.js";
import { GitHubClient, GitHubError, type FetchLike } from "./github-client.js";

type Ctx = Pick<PluginContext, "secrets" | "connections">;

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
    return await ctx.secrets.resolve(config.token, { companyId, configPath: "token" });
  } catch (error) {
    throw new GitHubError("provider_auth", `Paperclip could not resolve the token secret: ${reason(error)}`);
  }
}

export async function createGitHubClient(ctx: Ctx, companyId: string, config: GitHubConnectorConfig, fetchImpl: FetchLike): Promise<GitHubClient> {
  return new GitHubClient(config.apiBaseUrl, await resolveToken(ctx, companyId, config), fetchImpl);
}
