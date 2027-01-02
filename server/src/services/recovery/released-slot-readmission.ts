import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import type { RehomeWakeup } from "./legacy-workspace-rehome.js";

/**
 * ControleOnline fork (paperclip#360): `releaseOrphanActiveIssues` moves an
 * in_progress task with no live run back to `todo`
 * (`no_live_run_for_active_slot`) and schedules nothing. With timer heartbeats
 * off, that task only ran again on an outside event, so an agent that went
 * idle after finishing other work never came back to it (CON-1646: Developer
 * idle from 09:34Z, task parked in `todo` for 5 h with its card holding a
 * Working slot).
 *
 * This pass wakes such a task once its agent is really idle: agent `idle`, no
 * queued/running/retrying run of that agent at all, no run or wake for the
 * task, no open blocker. One task per agent per sweep (most urgent first), one
 * wake per release, and at most MAX_READMISSIONS_PER_DAY per task, so a run
 * that ends again without a disposition cannot loop (agents-brain-community#590).
 */
export const RELEASED_SLOT_READMITTED_ACTION = "issue.released_slot_readmitted";
export const RELEASED_SLOT_REASON = "no_live_run_for_active_slot";
export const MAX_READMISSIONS_PER_DAY = 3;
const ACTOR_ID = "released-slot-readmission";
export const RELEASED_SLOT_READMISSION_MESSAGE =
  "Paperclip woke the assignee for this task: its slot was released while the agent worked elsewhere, and the agent is idle now.";

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export type ReleasedSlotCandidate = {
  id: string; companyId: string; assigneeAgentId: string; priority: string; createdAt: Date;
  identifier: string | null; releasedAt: Date; readmissionsSinceRelease: number; readmissionsLastDay: number;
};

/** critical > high > medium > low, then the oldest release. */
export function compareReleasedSlotOrder(a: Pick<ReleasedSlotCandidate, "priority" | "releasedAt">,
  b: Pick<ReleasedSlotCandidate, "priority" | "releasedAt">): number {
  const rank = (priority: string) => PRIORITY_RANK[priority] ?? PRIORITY_RANK.medium;
  return rank(a.priority) - rank(b.priority) || new Date(a.releasedAt).getTime() - new Date(b.releasedAt).getTime();
}

/** Whether a released task may be woken now (cap per release and per day). */
export function releasedSlotReadmissionAllowed(candidate: Pick<ReleasedSlotCandidate, "readmissionsSinceRelease" | "readmissionsLastDay">) {
  return candidate.readmissionsSinceRelease === 0 && candidate.readmissionsLastDay < MAX_READMISSIONS_PER_DAY;
}

const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : ((value as { rows?: T[] })?.rows ?? []);

async function listCandidates(db: Db, scope: { companyId?: string }): Promise<ReleasedSlotCandidate[]> {
  const rows = await db.execute(sql`
    select i.id, i.company_id as "companyId", i.assignee_agent_id as "assigneeAgentId", i.priority,
      i.created_at as "createdAt", i.identifier, rel.created_at as "releasedAt",
      (select count(*) from activity_log x where x.company_id = i.company_id and x.entity_type = 'issue'
        and x.entity_id = i.id::text and x.action = ${RELEASED_SLOT_READMITTED_ACTION}
        and x.created_at >= rel.created_at)::int as "readmissionsSinceRelease",
      (select count(*) from activity_log x where x.company_id = i.company_id and x.entity_type = 'issue'
        and x.entity_id = i.id::text and x.action = ${RELEASED_SLOT_READMITTED_ACTION}
        and x.created_at > now() - interval '24 hours')::int as "readmissionsLastDay"
    from issues i
    inner join agents a on a.id = i.assignee_agent_id and a.company_id = i.company_id
    inner join companies c on c.id = i.company_id
    inner join lateral (
      -- The latest status change of the task must be the slot release itself.
      select l.created_at, l.details from activity_log l
      where l.company_id = i.company_id and l.entity_type = 'issue' and l.entity_id = i.id::text
        and l.details->>'status' is not null
      order by l.created_at desc limit 1
    ) rel on rel.details->>'reason' = ${RELEASED_SLOT_REASON}
    where i.status = 'todo'
      ${scope.companyId ? sql`and i.company_id = ${scope.companyId}` : sql``}
      and i.assignee_agent_id is not null and i.assignee_user_id is null and i.hidden_at is null
      and c.status = 'active'
      and a.status = 'idle'
      and a.lifecycle_state not in ('preparing', 'verifying', 'resuming')
      and jsonb_array_length(a.lifecycle_holds) = 0
      -- The agent is really idle: no run of it is queued, running or retrying.
      and not exists (select 1 from heartbeat_runs r where r.company_id = i.company_id and r.agent_id = i.assignee_agent_id
        and r.status in ('queued', 'running', 'scheduled_retry'))
      and not exists (select 1 from agent_wakeup_requests w where w.company_id = i.company_id
        and w.agent_id = i.assignee_agent_id and w.status in ('queued', 'claimed'))
      and not exists (select 1 from agent_wakeup_requests w where w.company_id = i.company_id
        and (w.payload->>'issueId') = i.id::text and w.status in ('queued', 'claimed', 'deferred_issue_execution'))
      and not exists (select 1 from issue_relations rl inner join issues blocker
        on blocker.id = rl.issue_id and blocker.company_id = rl.company_id
        where rl.company_id = i.company_id and rl.related_issue_id = i.id
          and rl.type = 'blocks' and blocker.status not in ('done', 'cancelled'))
    limit 500`);
  return rowsOf<ReleasedSlotCandidate>(rows).map(row => ({ ...row, createdAt: new Date(row.createdAt),
    releasedAt: new Date(row.releasedAt), readmissionsSinceRelease: Number(row.readmissionsSinceRelease),
    readmissionsLastDay: Number(row.readmissionsLastDay) }));
}

/** One paced pass, run from the recovery sweep. */
export async function wakeIdleAgentsForReleasedSlots(db: Db, wake: RehomeWakeup | null,
  scope: { companyId?: string } = {}) {
  const woken: string[] = [];
  if (!wake) return { woken };
  const byAgent = new Map<string, ReleasedSlotCandidate[]>();
  for (const candidate of await listCandidates(db, scope)) {
    if (!releasedSlotReadmissionAllowed(candidate)) continue;
    const list = byAgent.get(candidate.assigneeAgentId) ?? [];
    list.push(candidate);
    byAgent.set(candidate.assigneeAgentId, list);
  }
  for (const [agentId, candidates] of byAgent) {
    const [next] = candidates.sort(compareReleasedSlotOrder);
    try {
      // The ledger entry is written first: it is the per-release cap.
      await logActivity(db, { companyId: next.companyId, actorType: "system", actorId: ACTOR_ID, agentId,
        action: RELEASED_SLOT_READMITTED_ACTION, entityType: "issue", entityId: next.id,
        details: { identifier: next.identifier, message: RELEASED_SLOT_READMISSION_MESSAGE,
          releasedAt: next.releasedAt.toISOString(), attemptToday: next.readmissionsLastDay + 1,
          maxPerDay: MAX_READMISSIONS_PER_DAY } });
      await wake(agentId, {
        source: "automation", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: next.id, mutation: "released_slot_readmission" },
        requestedByActorType: "system", requestedByActorId: ACTOR_ID,
        contextSnapshot: { issueId: next.id, taskId: next.id, wakeReason: "issue_assigned", source: ACTOR_ID },
        issueStateGuard: { statuses: ["todo"], assigneeAgentId: agentId },
      });
      woken.push(next.id);
    } catch (error) {
      logger.warn({ err: error, agentId, issueId: next.id }, "released-slot readmission deferred to the next sweep");
    }
  }
  if (woken.length) logger.info({ event: "released_slot_readmission.pass", woken }, "idle agents woken for released tasks");
  return { woken };
}
