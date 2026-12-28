import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { issueService } from "../issues.js";

/**
 * ControleOnline fork (paperclip#374, agents-brain-community#663): a routine
 * execution task that stopped in `blocked` never left it. When the routine is
 * archived, or a later execution of the same routine already finished `done`,
 * nothing is left to wait for, yet the old execution stayed blocked forever and
 * polluted the recovery queue (CON-1407: old "Manager — destravar o board"
 * execution while the routine runs every 3 h; CON-960: execution of the
 * archived "Technical Documenter" routine).
 *
 * Rule, by state and without AI:
 * 1. routine archived: its executions in `blocked` or `todo` become `cancelled`;
 * 2. a later execution of the same routine is `done`: earlier executions in
 *    `blocked` become `cancelled`;
 * 3. an execution with a live run, or owned by a person, is never touched.
 * Each cancellation gets a system comment naming the reason. Applied on every
 * recovery sweep, so it also reaches executions that were already stuck.
 */
export const STALE_ROUTINE_EXECUTION_ARCHIVED_NOTE =
  "Paperclip cancelled this routine execution: the routine was archived, so nothing is left to run or wait for.";
export const staleRoutineExecutionSupersededNote = (identifier: string | null) =>
  `Paperclip cancelled this routine execution: a later execution of the same routine${identifier ? ` (${identifier})` : ""} already finished, so this one has nothing left to wait for.`;

type Candidate = { id: string; companyId: string; reason: "routine_archived" | "superseded_by_done"; supersededBy: string | null };

const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : ((value as { rows?: T[] })?.rows ?? []);

export async function listStaleRoutineExecutions(db: Db, scope: { companyId?: string } = {}): Promise<Candidate[]> {
  const rows = await db.execute(sql`
    select i.id, i.company_id as "companyId",
      case when r.status = 'archived' then 'routine_archived' else 'superseded_by_done' end as reason,
      (select later.identifier from issues later where later.company_id = i.company_id
        and later.origin_kind = 'routine_execution' and later.origin_id = i.origin_id
        and later.status = 'done' and later.created_at > i.created_at
        order by later.created_at desc limit 1) as "supersededBy"
    from issues i
    inner join routines r on r.company_id = i.company_id and r.id::text = i.origin_id
    where i.origin_kind = 'routine_execution'
      ${scope.companyId ? sql`and i.company_id = ${scope.companyId}` : sql``}
      and i.assignee_user_id is null and i.hidden_at is null
      and (
        (r.status = 'archived' and i.status in ('blocked', 'todo'))
        or (r.status <> 'archived' and i.status = 'blocked' and exists (
          select 1 from issues later where later.company_id = i.company_id
            and later.origin_kind = 'routine_execution' and later.origin_id = i.origin_id
            and later.status = 'done' and later.created_at > i.created_at))
      )
      and i.execution_run_id is null and i.checkout_run_id is null
      and not exists (select 1 from heartbeat_runs live where live.company_id = i.company_id
        and live.status in ('queued', 'running', 'scheduled_retry')
        and live.context_snapshot->>'issueId' = i.id::text)
    order by i.created_at
    limit 200`);
  return rowsOf<Candidate>(rows);
}

/** One pass, run from the recovery sweep. */
export async function cancelStaleRoutineExecutions(db: Db, scope: { companyId?: string } = {}) {
  const cancelled: string[] = [];
  const service = issueService(db);
  for (const candidate of await listStaleRoutineExecutions(db, scope)) {
    try {
      await service.update(candidate.id, { status: "cancelled", companyGuard: candidate.companyId });
      await service.addComment(candidate.id, candidate.reason === "routine_archived"
        ? STALE_ROUTINE_EXECUTION_ARCHIVED_NOTE : staleRoutineExecutionSupersededNote(candidate.supersededBy), {},
      { authorType: "system" });
      cancelled.push(candidate.id);
    } catch (error) {
      logger.warn({ err: error, issueId: candidate.id }, "stale routine execution left for the next sweep");
    }
  }
  if (cancelled.length) logger.info({ event: "stale_routine_execution.cancelled", cancelled }, "stale routine executions cancelled");
  return { cancelled };
}
