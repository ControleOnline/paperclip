import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { JiraConnectorConfig } from "./config.js";
import { ATLASSIAN_API, JiraClient, JiraError, basicEndpoint, oauthEndpoint, type FetchLike } from "./jira-client.js";

interface AccessibleResource {
  id?: string;
  url?: string;
}

type Ctx = Pick<PluginContext, "secrets" | "state">;

async function resolveSecret(ctx: Ctx, companyId: string, ref: NonNullable<JiraConnectorConfig["apiToken"]>, configPath: string): Promise<string> {
  try {
    return await ctx.secrets.resolve(ref, { companyId, configPath });
  } catch (error) {
    throw new JiraError("provider_auth", `Paperclip could not resolve the ${configPath} secret: ${error instanceof Error ? error.message : String(error)}`);
  }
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

export async function createJiraClient(ctx: Ctx, companyId: string, config: JiraConnectorConfig, fetchImpl: FetchLike): Promise<JiraClient> {
  const extraFields = [
    ...(config.acceptanceCriteriaField ? [config.acceptanceCriteriaField] : []),
    ...config.routingRules.flatMap((r) => (r.kind === "custom_field" && r.field ? [r.field] : [])),
  ];
  if (config.authMode === "basic") {
    if (!config.apiToken) throw new JiraError("config_invalid", "apiToken is not configured");
    const token = await resolveSecret(ctx, companyId, config.apiToken, "apiToken");
    return new JiraClient(basicEndpoint(config.siteUrl, config.email, token), fetchImpl, extraFields);
  }
  if (!config.oauthAccessToken) throw new JiraError("config_invalid", "oauthAccessToken is not configured");
  const token = await resolveSecret(ctx, companyId, config.oauthAccessToken, "oauthAccessToken");
  const stateKey = { scopeKind: "company" as const, scopeId: companyId, namespace: "jira", stateKey: `cloud-id:${config.siteHost}` };
  let cloudId = config.cloudId;
  if (!cloudId) {
    const cached = await ctx.state.get(stateKey);
    cloudId = typeof cached === "string" ? cached : await discoverCloudId(fetchImpl, token, config.siteHost);
    if (cached !== cloudId) await ctx.state.set(stateKey, cloudId);
  }
  return new JiraClient(oauthEndpoint(cloudId, token), fetchImpl, extraFields);
}
