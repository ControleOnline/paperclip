import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";

/**
 * ControleOnline fork (#43): only one open task of a routine may hold the
 * routine's execution slot (`issues_open_routine_execution_uq`). A task kept
 * that slot through a run that never started, or that ended with no follow-up,
 * so the routine's other task (already in progress) could never be claimed:
 * with maxActiveIssues=1 the holder's queued run also waited forever. Before a
 * claim binds the slot, release it from holders whose run is not executing.
 *
 * A holder keeps the slot while its run is running, owned by a live process,
 * or has a follow-up (scheduled retry, queued or running retry). A run that
 * ended keeps the slot for a grace period, so a scheduled resume can take it
 * back; after that period the slot expires.
 */
export const ENDED_RUN_SLOT_GRACE_MS = 6 * 60 * 60_000;
const OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
const FOLLOW_UP_STATUSES = ["queued", "scheduled_retry", "running"] as const;

export type ReleasedRoutineSlot = { issueId: string; heldByRunId: string; reason: "run_missing" | "run_never_started" | "run_ended" };

export async function releaseIdleRoutineExecutionSlots(
  tx: Pick<Db, "select" | "update">,
  input: {
    companyId: string;
    issueId: string;
    claimingRunId: string;
    isLive: (runId: string) => boolean;
    isTerminal: (status: string | null | undefined) => boolean;
    now?: Date;
  },
): Promise<ReleasedRoutineSlot[]> {
  const [claiming] = await tx
    .select({ originKind: issues.originKind, originId: issues.originId, originFingerprint: issues.originFingerprint })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
  if (!claiming || claiming.originKind !== "routine_execution" || !claiming.originId) return [];

  const holders = await tx
    .select({ id: issues.id, executionRunId: issues.executionRunId })
    .from(issues)
    .where(and(
      eq(issues.companyId, input.companyId),
      eq(issues.originKind, "routine_execution"),
      eq(issues.originId, claiming.originId),
      claiming.originFingerprint === null ? isNull(issues.originFingerprint) : eq(issues.originFingerprint, claiming.originFingerprint),
      ne(issues.id, input.issueId),
      isNull(issues.hiddenAt),
      isNotNull(issues.executionRunId),
      inArray(issues.status, [...OPEN_STATUSES]),
    ));

  const released: ReleasedRoutineSlot[] = [];
  for (const holder of holders) {
    const heldBy = holder.executionRunId!;
    if (heldBy === input.claimingRunId || input.isLive(heldBy)) continue;
    const [run] = await tx
      .select({ status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt, updatedAt: heartbeatRuns.updatedAt })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, heldBy), eq(heartbeatRuns.companyId, input.companyId)));
    let reason: ReleasedRoutineSlot["reason"] | null = null;
    if (!run) reason = "run_missing";
    else if (run.status === "queued" && !run.startedAt) reason = "run_never_started";
    else if (input.isTerminal(run.status)
      && (input.now ?? new Date()).getTime() - (run.finishedAt ?? run.updatedAt).getTime() >= ENDED_RUN_SLOT_GRACE_MS) {
      const [followUp] = await tx
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, input.companyId),
          eq(heartbeatRuns.retryOfRunId, heldBy),
          inArray(heartbeatRuns.status, [...FOLLOW_UP_STATUSES]),
        ))
        .limit(1);
      if (!followUp) reason = "run_ended";
    }
    if (!reason) continue;
    const cleared = await tx
      .update(issues)
      .set({ executionRunId: null, executionLockedAt: null, updatedAt: input.now ?? new Date() })
      .where(and(eq(issues.id, holder.id), eq(issues.companyId, input.companyId), eq(issues.executionRunId, heldBy)))
      .returning({ id: issues.id });
    if (cleared.length > 0) released.push({ issueId: holder.id, heldByRunId: heldBy, reason });
  }
  return released;
}
