import { agents, issues, type Db } from "@paperclipai/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { asNumber, parseObject } from "../../adapters/utils.js";

export function readMaxActiveIssues(runtimeConfig: unknown): number | null {
  const heartbeat = parseObject(parseObject(runtimeConfig).heartbeat);
  const raw = heartbeat.maxActiveIssues;
  if (raw === undefined || raw === null || raw === "") return null;
  const parsed = Math.floor(asNumber(raw, 0));
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
}

/**
 * An issue is active while it is in_progress AND the agent still has a run for it
 * (queued, running or waiting to retry). An in_progress issue with no run left is
 * waiting (on delegated work, a routine fire or a person) and must not hold the
 * agent's other queued work forever (#60).
 */
export async function listActiveIssueIdsForAgent(db: Db, agentId: string, exceptIssueId?: string): Promise<Set<string>> {
  const conditions = [eq(issues.assigneeAgentId, agentId), eq(issues.status, "in_progress"),
    sql`exists (select 1 from heartbeat_runs pending where pending.company_id = ${issues.companyId}
      and pending.agent_id = ${agentId} and pending.status in ('queued', 'running', 'scheduled_retry')
      and pending.context_snapshot->>'issueId' = ${issues.id}::text)`];
  if (exceptIssueId) conditions.push(ne(issues.id, exceptIssueId));
  const rows = await db.select({ id: issues.id }).from(issues).where(and(...conditions));
  return new Set(rows.map((row) => row.id));
}

export function activeIssueLimitAllows(limit: number | null, activeIssueIds: ReadonlySet<string>, issueId: string | null) {
  if (limit === null || !issueId) return true;
  if (activeIssueIds.has(issueId)) return true;
  return activeIssueIds.size < limit;
}

export async function findActiveIssueLimitConflict(db: Db, agentId: string, issueId: string) {
  const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, agentId));
  const limit = readMaxActiveIssues(agent?.runtimeConfig);
  if (limit === null) return null;
  const others = await listActiveIssueIdsForAgent(db, agentId, issueId);
  return others.size >= limit ? { maxActiveIssues: limit, activeIssueIds: [...others] } : null;
}
