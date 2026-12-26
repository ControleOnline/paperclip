import { and, eq, inArray, isNull } from "drizzle-orm";
import { type Db, activityLog, companies, mcpOauthGrants } from "@paperclipai/db";

/**
 * Per-company selection for personal MCP connections (ControleOnline #167).
 *
 * A personal grant lists the organizations the person checked at consent
 * (`company_ids`). Every organization stands on its own: removing one, leaving
 * one or one being archived never affects the others. `company_id` is only the
 * lifecycle record (revocation fences, audit rows); it is never an authority
 * requirement for the other selected organizations.
 */

type GrantRow = typeof mcpOauthGrants.$inferSelect;
type Membership = { companyId: string; status: string; membershipRole?: string | null };
export type McpCompany = { id: string; name: string; issuePrefix: string; status: string };
export type ConsentInput = { companyId?: string; companyIds?: string[]; allowWrites: boolean; allowConfiguration?: boolean };

/**
 * The companies a grant may act in. Personal grants carry the explicit list the
 * person selected at consent; agent grants are always bound to their one company.
 * An empty list only exists on rows written by an older release and means exactly
 * `company_id` - it never widens to other memberships. Callers must still recheck
 * live membership for the company of each call.
 */
export function mcpGrantCompanyIds(grant: Pick<GrantRow, "companyId" | "companyIds" | "purpose">): string[] {
  if (grant.purpose !== "personal") return [grant.companyId];
  const ids = Array.isArray(grant.companyIds) ? grant.companyIds.filter((id): id is string => typeof id === "string") : [];
  return ids.length ? [...new Set(ids)] : [grant.companyId];
}

/**
 * The explicit company selection of one consent: `companyIds` from the personal
 * consent screen, or the single `companyId` of agent and older clients. Consent
 * order is kept; duplicates are dropped.
 */
export function consentCompanyIds(input: Pick<ConsentInput, "companyId" | "companyIds">): string[] {
  return [...new Set(input.companyIds ?? (input.companyId ? [input.companyId] : []))];
}

/**
 * The selected companies the person can reach right now, in consent order: an
 * active membership and a company that is not archived. Each one is checked on
 * its own, so losing one never hides the others.
 */
export async function liveSelectedCompanies<M extends Membership>(queryDb: Db, grant: Pick<GrantRow, "companyId" | "companyIds" | "purpose">, memberships: M[]) {
  const selected = mcpGrantCompanyIds(grant);
  const active = new Map(memberships.filter(m => m.status === "active" && selected.includes(m.companyId)).map(m => [m.companyId, m]));
  if (!active.size) return [];
  const rows = await queryDb.select({ id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, status: companies.status })
    .from(companies).where(inArray(companies.id, [...active.keys()]));
  return selected.flatMap(id => {
    const company = rows.find(row => row.id === id);
    const membership = active.get(id);
    return company && membership && company.status !== "archived" ? [{ company: company as McpCompany, membership }] : [];
  });
}

/**
 * Validate a consent selection inside the approval transaction. Fails closed: at
 * least one company, agent connections exactly one, a request pinned to one
 * company accepts only that company, and every selected company must be a live,
 * active membership that is not archived. Returns the memberships in order.
 */
export async function assertConsentSelection<M extends Membership>(queryDb: Db, selected: string[], memberships: M[],
  options: { agentConnection: boolean; requestedCompanyId: string | null; deny: (message: string) => Error }): Promise<M[]> {
  const { deny } = options;
  if (!selected.length) throw deny("Choose at least one organization for this connection.");
  if (options.agentConnection && selected.length !== 1) throw deny("Agent connections are limited to one organization.");
  if (options.requestedCompanyId && (selected.length !== 1 || selected[0] !== options.requestedCompanyId)) throw deny("Choose an available organization for this request.");
  const chosen = selected.map(companyId => memberships.find(m => m.companyId === companyId && m.status === "active"));
  if (chosen.some(m => !m)) throw deny("Choose an available organization for this request.");
  const rows = await queryDb.select({ id: companies.id, status: companies.status }).from(companies).where(inArray(companies.id, selected));
  if (selected.some(companyId => { const company = rows.find(row => row.id === companyId); return !company || company.status === "archived"; })) {
    throw deny("This organization is no longer available.");
  }
  return chosen as M[];
}

/**
 * Remove one company from the signed-in person's own connection. Calls for that
 * company are refused from the next request on; the other companies keep working.
 * Removing the last company revokes the whole connection.
 */
export function connectionCompanyRemoval(db: Db, revokeConnection: (id: string, userId: string) => Promise<void>, missing: () => Error) {
  return async function removeConnectionCompany(id: string, userId: string, companyId: string): Promise<{ revoked: boolean; companyIds: string[] }> {
    const owned = and(eq(mcpOauthGrants.id, id), eq(mcpOauthGrants.userId, userId), isNull(mcpOauthGrants.revokedAt));
    const [candidate] = await db.select().from(mcpOauthGrants).where(owned);
    if (!candidate || !mcpGrantCompanyIds(candidate).includes(companyId)) throw missing();
    if (mcpGrantCompanyIds(candidate).length === 1) {
      await revokeConnection(id, userId);
      return { revoked: true, companyIds: [] };
    }
    const remaining = await db.transaction(async tx => {
      const [grant] = await tx.select().from(mcpOauthGrants).where(owned).for("update");
      if (!grant || !mcpGrantCompanyIds(grant).includes(companyId)) throw missing();
      const next = mcpGrantCompanyIds(grant).filter(value => value !== companyId);
      if (!next.length) return null;
      // `company_id` is never rewritten: it anchors revocation and audit records.
      // Authentication does not depend on it (see liveSelectedCompanies).
      await tx.update(mcpOauthGrants).set({ companyIds: next }).where(eq(mcpOauthGrants.id, grant.id));
      await tx.insert(activityLog).values({ companyId, actorType: "user", actorId: userId, action: "mcp.connection_company_removed",
        entityType: "mcp_connection", entityId: grant.id, details: { clientId: grant.clientId, companyId, remainingCompanyIds: next } });
      return next;
    });
    // A concurrent removal emptied the list between the read and the lock.
    if (!remaining) { await revokeConnection(id, userId); return { revoked: true, companyIds: [] }; }
    return { revoked: false, companyIds: remaining };
  };
}
