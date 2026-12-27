import { and, eq, gt, sql } from "drizzle-orm";
import { type Db, activityLog, mcpOauthGrants, mcpOauthTokens } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";

/**
 * Sanitized cause of a rejected MCP access token (#192). Never carries the token,
 * its hash, or any other secret; only the grant id and its lifecycle facts.
 */
export type McpAccessFailureCause =
  | "token_missing" | "token_unknown" | "token_expired" | "token_expired_no_refresh"
  | "grant_revoked" | "resource_mismatch" | "principal_unavailable" | "internal_error";

export type McpAccessFailure = {
  cause: McpAccessFailureCause;
  grant?: Pick<typeof mcpOauthGrants.$inferSelect, "id" | "companyId" | "userId" | "scopes">;
};

export const MCP_ACCESS_FAILURE_NEXT_STEP: Record<McpAccessFailureCause, string> = {
  token_missing: "Send the access token as a Bearer header.",
  token_unknown: "The token was never issued here or its grant was deleted; reconnect the assistant.",
  token_expired: "The client must use its refresh token; check that it rotates refresh tokens.",
  token_expired_no_refresh: "This connection has no refresh token (no offline_access). Reconnect once; new connections get a refresh token.",
  grant_revoked: "The connection was revoked (user, OAuth revocation or refresh replay). Check activity mcp.connection_revoked, then reconnect.",
  resource_mismatch: "The token belongs to another MCP resource or public origin. Check PAPERCLIP_PUBLIC_URL.",
  principal_unavailable: "The person lost membership in every selected company, or those companies are archived. Check memberships.",
  internal_error: "Server-side failure while validating the token. Check the server log; the client should retry.",
};

/**
 * Personal assistant clients that registered the refresh_token grant always get
 * offline_access, so they receive a rotating refresh token instead of a single
 * 15-minute access token. Without it every connection died 15 minutes after
 * consent and needed a manual reconnect (#192, 2026-12-13 incident).
 */
export function needsPersonalRefreshScope(scopes: readonly string[], grantTypes: readonly string[], personal: boolean) {
  return personal && grantTypes.includes("refresh_token") && !scopes.includes("offline_access");
}

/** Explains why an access token hash did not authenticate. Read-only. */
export async function classifyMcpAccessFailure(db: Db, tokenHash: string, resource: string): Promise<McpAccessFailure> {
  const [row] = await db.select({ token: mcpOauthTokens, grant: mcpOauthGrants })
    .from(mcpOauthTokens).innerJoin(mcpOauthGrants, eq(mcpOauthTokens.grantId, mcpOauthGrants.id))
    .where(and(eq(mcpOauthTokens.tokenHash, tokenHash), eq(mcpOauthTokens.kind, "access")));
  if (!row) return { cause: "token_unknown" };
  const grant = { id: row.grant.id, companyId: row.grant.companyId, userId: row.grant.userId, scopes: row.grant.scopes };
  if (row.grant.revokedAt) return { cause: "grant_revoked", grant };
  if (row.grant.resource !== resource) return { cause: "resource_mismatch", grant };
  if (row.token.expiresAt && row.token.expiresAt <= new Date()) {
    return { cause: row.grant.scopes.includes("offline_access") ? "token_expired" : "token_expired_no_refresh", grant };
  }
  return { cause: "principal_unavailable", grant };
}

export const MCP_ACCESS_FAILING_ACTION = "mcp.connection_access_failing";

/**
 * Logs every rejection with a sanitized cause and raises one activity alert per
 * grant and cause when failures repeat. The alert is deduplicated in the
 * database, so restarts and replicas do not repeat it inside the window.
 * An expired access token alone is normal OAuth flow (the client refreshes), so
 * it never alerts; only repeated failures do.
 */
export function createMcpAccessFailureMonitor(db: Db, options: { threshold?: number; windowMs?: number; dedupMs?: number } = {}) {
  const threshold = options.threshold ?? 3, windowMs = options.windowMs ?? 10 * 60_000, dedupMs = options.dedupMs ?? 60 * 60_000;
  const recent = new Map<string, { count: number; since: number }>();
  return async function record(failure: McpAccessFailure, resource: string): Promise<boolean> {
    const { cause, grant } = failure;
    const fields = { cause, grantId: grant?.id ?? null, companyId: grant?.companyId ?? null, resource };
    if (!grant) {
      // Unattributed rejections are mostly scanners and stale clients; keep them quiet.
      if (cause === "internal_error") logger.error({ mcpAccessFailure: fields }, "Paperclip MCP token validation failed internally");
      else logger.debug({ mcpAccessFailure: fields }, "Paperclip MCP access rejected");
      return false;
    }
    logger.warn({ mcpAccessFailure: fields }, "Paperclip MCP access rejected");
    if (cause === "token_expired") return false;
    const key = grant.id + ":" + cause, now = Date.now();
    const entry = recent.get(key);
    const next = entry && now - entry.since <= windowMs ? { count: entry.count + 1, since: entry.since } : { count: 1, since: now };
    recent.set(key, next);
    if (recent.size > 10_000) recent.delete(recent.keys().next().value!);
    if (next.count < threshold) return false;
    recent.delete(key);
    try {
      const [existing] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityType, "mcp_connection"), eq(activityLog.entityId, grant.id), eq(activityLog.action, MCP_ACCESS_FAILING_ACTION),
        gt(activityLog.createdAt, new Date(now - dedupMs)), sql`${activityLog.details}->>'cause' = ${cause}`));
      if (existing) return false;
      await logActivity(db, { companyId: grant.companyId, actorType: "system", actorId: "mcp_oauth",
        action: MCP_ACCESS_FAILING_ACTION, entityType: "mcp_connection", entityId: grant.id,
        details: { cause, failures: next.count, windowMinutes: Math.round(windowMs / 60_000), userId: grant.userId, nextStep: MCP_ACCESS_FAILURE_NEXT_STEP[cause] } });
      return true;
    } catch { logger.warn({ mcpAccessFailure: fields }, "Could not record the Paperclip MCP access alert"); return false; }
  };
}
