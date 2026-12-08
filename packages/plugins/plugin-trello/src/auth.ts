import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { SecretRef, TrelloConnectorConfig } from "./config.js";
import { TrelloClient, TrelloError, type FetchLike, type RateLimiter } from "./trello-client.js";

type Ctx = Pick<PluginContext, "secrets">;

async function resolveSecret(ctx: Ctx, companyId: string, ref: SecretRef | null, configPath: string): Promise<string> {
  if (!ref) throw new TrelloError("config_invalid", `${configPath} is not configured`);
  try {
    return await ctx.secrets.resolve(ref, { companyId, configPath });
  } catch (error) {
    throw new TrelloError("provider_auth", `Paperclip could not resolve the ${configPath} secret: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createTrelloClient(ctx: Ctx, companyId: string, config: TrelloConnectorConfig, fetchImpl: FetchLike, limiter?: RateLimiter): Promise<TrelloClient> {
  const apiKey = await resolveSecret(ctx, companyId, config.apiKey, "apiKey");
  const apiToken = await resolveSecret(ctx, companyId, config.apiToken, "apiToken");
  return new TrelloClient({ apiKey, apiToken, fetch: fetchImpl, limiter });
}
