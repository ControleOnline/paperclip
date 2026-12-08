import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { JiraConnectorConfig } from "./config.js";
import { ATLASSIAN_API, JiraClient, JiraError, basicEndpoint, oauthEndpoint, type FetchLike } from "./jira-client.js";

interface AccessibleResource {
  id?: string;
  url?: string;
}

type Ctx = Pick<PluginContext, "secrets" | "state">;

const SECRET_TTL_MS = 5 * 60_000;

/**
 * Resolved secrets, reused for a few minutes. The host rate-limits secret
 * resolution, and a burst of issue events (a reconcile, a bulk status change)
 * would otherwise resolve the same secret once per issue (#61).
 */
export class SecretCache {
  private readonly entries = new Map<string, { value: Promise<string>; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = SECRET_TTL_MS) {}

  resolve(companyId: string, key: string, load: () => Promise<string>): Promise<string> {
    const cacheKey = `${companyId}|${key}`;
    const hit = this.entries.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) return hit.value;
    const entry = { value: load(), expiresAt: this.now() + this.ttlMs };
    this.entries.set(cacheKey, entry);
    entry.value.catch(() => {
      if (this.entries.get(cacheKey) === entry) this.entries.delete(cacheKey);
    });
    return entry.value;
  }

  /** Drops a company's secrets, e.g. after Jira rejected the token. */
  forget(companyId: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(`${companyId}|`)) this.entries.delete(key);
  }
}

async function resolveSecret(ctx: Ctx, companyId: string, ref: NonNullable<JiraConnectorConfig["apiToken"]>, configPath: string, cache?: SecretCache): Promise<string> {
  const load = async () => {
    try {
      return await ctx.secrets.resolve(ref, { companyId, configPath });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new JiraError(/rate limit/i.test(message) ? "provider_rate_limited" : "provider_auth", `Paperclip could not resolve the ${configPath} secret: ${message}`);
    }
  };
  return cache ? cache.resolve(companyId, `${configPath}:${JSON.stringify(ref)}`, load) : load();
}

export async function discoverCloudId(fetchImpl: FetchLike, accessToken: string, siteHost: string): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(`${ATLASSIAN_API}/oauth/token/accessible-resources`, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
  } catch (error) {
    throw new JiraError("provider_request", `accessible-resources request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new JiraError("provider_auth", `The Jira connection token was rejected (${response.status}). Paperclip refreshes it when the Jira connection is used; reconnect Jira if this persists.`, response.status);
  }
  if (!response.ok) throw new JiraError("provider_status", `accessible-resources returned ${response.status}`, response.status);
  const resources = (await response.json()) as AccessibleResource[];
  const match = Array.isArray(resources)
    ? resources.find((r) => {
      try {
        return typeof r.url === "string" && new URL(r.url).host.toLowerCase() === siteHost;
      } catch {
        return false;
      }
    })
    : undefined;
  if (!match?.id) throw new JiraError("config_invalid", `The Jira connection token has no access to ${siteHost}`);
  return match.id;
}

export async function createJiraClient(ctx: Ctx, companyId: string, config: JiraConnectorConfig, fetchImpl: FetchLike, cache?: SecretCache): Promise<JiraClient> {
  const extraFields = [
    ...(config.acceptanceCriteriaField ? [config.acceptanceCriteriaField] : []),
    ...config.routingRules.flatMap((r) => (r.kind === "custom_field" && r.field ? [r.field] : [])),
  ];
  if (config.authMode === "basic") {
    if (!config.apiToken) throw new JiraError("config_invalid", "apiToken is not configured");
    const token = await resolveSecret(ctx, companyId, config.apiToken, "apiToken", cache);
    return new JiraClient(basicEndpoint(config.siteUrl, config.email, token), fetchImpl, extraFields);
  }
  if (!config.oauthAccessToken) throw new JiraError("config_invalid", "oauthAccessToken is not configured");
  const token = await resolveSecret(ctx, companyId, config.oauthAccessToken, "oauthAccessToken", cache);
  const stateKey = { scopeKind: "company" as const, scopeId: companyId, namespace: "jira", stateKey: `cloud-id:${config.siteHost}` };
  let cloudId = config.cloudId;
  if (!cloudId) {
    const cached = await ctx.state.get(stateKey);
    cloudId = typeof cached === "string" ? cached : await discoverCloudId(fetchImpl, token, config.siteHost);
    if (cached !== cloudId) await ctx.state.set(stateKey, cloudId);
  }
  return new JiraClient(oauthEndpoint(cloudId, token), fetchImpl, extraFields);
}
