/**
 * Plugin access to a company's existing OAuth app connection.
 *
 * A plugin may use a connection only when the company bound one of that
 * connection's credential secrets to the plugin through a `secret_ref` config
 * field. Only shared connections qualify: personal and per-agent credentials
 * never reach a plugin. The host refreshes the token first when it is expired,
 * so the refresh token stays in the host.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySecretBindings, connectionGrants, toolConnections } from "@paperclipai/db";
import { notFound, unprocessable } from "../errors.js";

export interface PluginConnectionAccessToken {
  accessToken: string;
  tokenType: string;
}

export interface PluginConnectionCandidate {
  id: string;
  companyId: string;
  enabled: boolean;
  status: string;
  credentialPolicy: string;
  credentialSecretIds: string[];
}

export interface PluginConnectionTokenDeps {
  pluginId: string;
  loadConnection(companyId: string, connectionId: string): Promise<PluginConnectionCandidate | null>;
  boundSecretIds(companyId: string, secretIds: string[]): Promise<string[]>;
  resolveHeaders(companyId: string, connectionId: string): Promise<Record<string, string>>;
  rateLimit?: { maxAttempts: number; windowMs: number };
  now?: () => number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function bearerToken(headers: Record<string, string>): string | null {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === "authorization");
  const value = key ? headers[key] : undefined;
  const match = value ? /^Bearer\s+(.+)$/i.exec(value.trim()) : null;
  return match?.[1] ?? null;
}

export function createPluginConnectionTokens(deps: PluginConnectionTokenDeps) {
  const { maxAttempts, windowMs } = deps.rateLimit ?? { maxAttempts: 30, windowMs: 60_000 };
  const now = deps.now ?? Date.now;
  const attempts = new Map<string, number[]>();

  function allow(key: string): boolean {
    const windowStart = now() - windowMs;
    const recent = (attempts.get(key) ?? []).filter((at) => at > windowStart);
    if (recent.length >= maxAttempts) return false;
    recent.push(now());
    attempts.set(key, recent);
    return true;
  }

  return {
    async getAccessToken(params: { companyId: string; connectionId: string }): Promise<PluginConnectionAccessToken> {
      const connectionId = typeof params.connectionId === "string" ? params.connectionId.trim() : "";
      if (!connectionId) throw unprocessable("connectionId is required", { code: "connection_id_required" });
      if (!allow(`${params.companyId}:${deps.pluginId}`)) {
        const error = new Error("Rate limit exceeded for connection token requests");
        error.name = "RateLimitExceededError";
        throw error;
      }
      const connection = await deps.loadConnection(params.companyId, connectionId);
      if (!connection || connection.companyId !== params.companyId) throw notFound("Tool connection not found");
      if (connection.credentialPolicy !== "shared") {
        throw unprocessable("Only shared connections are available to plugins", { code: "connection_not_shared" });
      }
      if (!connection.enabled || connection.status !== "active") {
        throw unprocessable("This connection is not active. Reconnect it in the company apps.", { code: "connection_inactive" });
      }
      const bound = await deps.boundSecretIds(params.companyId, connection.credentialSecretIds);
      if (bound.length === 0) {
        throw unprocessable(`Connection is not bound to plugin:${deps.pluginId}. Select one of its credentials in the plugin settings.`, {
          code: "binding_missing",
        });
      }
      const accessToken = bearerToken(await deps.resolveHeaders(params.companyId, connection.id));
      if (!accessToken) {
        throw unprocessable("This connection has no OAuth access token", { code: "connection_token_missing" });
      }
      return { accessToken, tokenType: "Bearer" };
    },
  };
}

export function createDbPluginConnectionTokens(db: Db, pluginId: string) {
  return createPluginConnectionTokens({
    pluginId,
    async loadConnection(companyId, connectionId) {
      const [row] = await db
        .select({
          id: toolConnections.id,
          companyId: toolConnections.companyId,
          enabled: toolConnections.enabled,
          status: toolConnections.status,
          credentialPolicy: toolConnections.credentialPolicy,
          credentialSecretRefs: toolConnections.credentialSecretRefs,
        })
        .from(toolConnections)
        .where(and(
          eq(toolConnections.companyId, companyId),
          UUID.test(connectionId) ? eq(toolConnections.id, connectionId) : eq(toolConnections.uid, connectionId),
        ))
        .limit(1);
      if (!row) return null;
      const grants = await db
        .select({ credentialSecretRefs: connectionGrants.credentialSecretRefs })
        .from(connectionGrants)
        .where(and(
          eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.connectionId, row.id),
          eq(connectionGrants.kind, "organization"),
          eq(connectionGrants.status, "active"),
        ));
      const secretIds = new Set([
        ...row.credentialSecretRefs.map((ref) => ref.secretId),
        ...grants.flatMap((grant) => grant.credentialSecretRefs.map((ref) => ref.secretId)),
      ]);
      return {
        id: row.id,
        companyId: row.companyId,
        enabled: row.enabled,
        status: row.status,
        credentialPolicy: row.credentialPolicy,
        credentialSecretIds: [...secretIds],
      };
    },
    async boundSecretIds(companyId, secretIds) {
      if (secretIds.length === 0) return [];
      const rows = await db
        .select({ secretId: companySecretBindings.secretId })
        .from(companySecretBindings)
        .where(and(
          eq(companySecretBindings.companyId, companyId),
          eq(companySecretBindings.targetType, "plugin"),
          eq(companySecretBindings.targetId, pluginId),
          inArray(companySecretBindings.secretId, secretIds),
        ));
      return rows.map((row) => row.secretId);
    },
    async resolveHeaders(companyId, connectionId) {
      const { toolAccessService } = await import("./tool-access.js");
      return toolAccessService(db).resolvePluginConnectionHeaders(companyId, connectionId, pluginId);
    },
  });
}
