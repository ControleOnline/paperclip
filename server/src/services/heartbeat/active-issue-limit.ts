import { agents, issues, type Db } from "@paperclipai/db";
import { and, eq, isNull, ne, notExists, sql } from "drizzle-orm";
import { asNumber, parseObject } from "../../adapters/utils.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";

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

/**
 * Moves the agent's orphaned in_progress issues back to todo: in_progress with no
 * live run for the issue, so nothing is working on them. Without this, a task whose
 * run ended without completing it kept its slot, or was not counted, and the agent
 * ended up with a second in_progress task. The move is guarded (it re-checks the
 * state in the same statement), keeps the issue and its history, and is logged.
 *
 * An issue with a scheduled monitor (monitorNextCheckAt set) is not orphaned: it is
 * waiting on purpose and the monitor tick wakes it. The tick only picks in_progress
 * or in_review issues, so moving it to todo silently killed the monitor (#348).
 * Such an issue has no live run, so it already does not count as an active slot.
 */
export async function releaseOrphanActiveIssues(db: Db, agentId: string, exceptIssueId?: string): Promise<string[]> {
  const publications: ActivityPublication[] = [];
  const released = await db.transaction(async (tx) => {
    const rows = await tx.update(issues).set({
      status: "todo",
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
      updatedAt: new Date(),
    }).where(and(
      eq(issues.assigneeAgentId, agentId),
      eq(issues.status, "in_progress"),
      isNull(issues.assigneeUserId),
      isNull(issues.monitorNextCheckAt),
      exceptIssueId ? ne(issues.id, exceptIssueId) : undefined,
      notExists(sql`(select 1 from heartbeat_runs live where live.company_id = ${issues.companyId}
        and live.status in ('queued', 'running', 'scheduled_retry')
        and live.context_snapshot->>'issueId' = ${issues.id}::text)`),
    )).returning({ id: issues.id, companyId: issues.companyId });
    for (const row of rows) {
      await logActivity(tx as unknown as Db, {
        companyId: row.companyId,
        actorType: "system",
        actorId: "system",
        action: "issue.updated",
        entityType: "issue",
        entityId: row.id,
        agentId,
        details: { status: "todo", previousStatus: "in_progress", reason: "no_live_run_for_active_slot", _previous: { status: "in_progress" } },
      }, publications);
    }
    return rows.map((row) => row.id);
  });
  publications.forEach(publishActivity);
  return released;
}

export function activeIssueLimitAllows(limit: number | null, activeIssueIds: ReadonlySet<string>, issueId: string | null) {
  if (limit === null || !issueId) return true;
  if (activeIssueIds.has(issueId)) return true;
  return activeIssueIds.size < limit;
}

export async function findActiveIssueLimitConflict(db: Db, agentId: string, issueId?: string) {
  const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, agentId));
  const limit = readMaxActiveIssues(agent?.runtimeConfig);
  if (limit === null) return null;
  await releaseOrphanActiveIssues(db, agentId, issueId);
  const others = await listActiveIssueIdsForAgent(db, agentId, issueId);
  return others.size >= limit ? { maxActiveIssues: limit, activeIssueIds: [...others] } : null;
}
