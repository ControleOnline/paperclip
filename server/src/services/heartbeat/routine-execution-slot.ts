import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { heartbeatRuns, issues, routines, type Db } from "@paperclipai/db";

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

/**
 * ControleOnline fork (#43): the details code of the 409 a claim gets when
 * another open task of the routine holds its execution slot.
 */
export const ROUTINE_SLOT_HELD_CODE = "routine_execution_slot_held";

export type RoutineSlotConflictRecovery =
  | { action: "cancel"; reason: string }
  | { action: "released"; released: ReleasedRoutineSlot[] }
  | { action: "wait"; holderKey: string };

async function readClaimingRoutine(db: Pick<Db, "select">, companyId: string, issueId: string) {
  const [claiming] = await db
    .select({ originKind: issues.originKind, originId: issues.originId, originFingerprint: issues.originFingerprint })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
  return claiming?.originKind === "routine_execution" && claiming.originId ? { ...claiming, originId: claiming.originId } : null;
}

/**
 * Which tasks hold the routine's slot, and through which run. A refused claim
 * waits while this stays the same; any change makes it worth claiming again.
 */
export async function readRoutineSlotHolderKey(db: Pick<Db, "select">, companyId: string, issueId: string): Promise<string> {
  const claiming = await readClaimingRoutine(db, companyId, issueId);
  if (!claiming) return "";
  const holders = await db
    .select({ id: issues.id, executionRunId: issues.executionRunId, status: issues.status })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      eq(issues.originKind, "routine_execution"),
      eq(issues.originId, claiming.originId),
      claiming.originFingerprint === null ? isNull(issues.originFingerprint) : eq(issues.originFingerprint, claiming.originFingerprint),
      ne(issues.id, issueId),
      isNull(issues.hiddenAt),
      isNotNull(issues.executionRunId),
      inArray(issues.status, [...OPEN_STATUSES]),
    ));
  const runIds = holders.map((holder) => holder.executionRunId!);
  const runs = runIds.length > 0
    ? await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds)))
    : [];
  const runStatus = new Map(runs.map((run) => [run.id, run.status]));
  return holders.map((holder) => `${holder.id}:${holder.executionRunId}:${runStatus.get(holder.executionRunId!) ?? "missing"}`)
    .sort().join(",");
}

/**
 * Settles a claim refused because the routine's slot is held. Runs after the
 * refused claim rolled back, in its own transaction, so a release sticks.
 * - The routine is archived: nothing will free the slot for this run, so the
 *   caller cancels the queued run with the returned reason.
 * - The holder's run is gone or never started, or ended past the grace period
 *   with no follow-up: the slot is orphaned and is released now.
 * - Otherwise the holder still owns it: the caller backs off until the
 *   returned holder key changes or the backoff ends.
 */
export async function recoverRoutineSlotConflict(
  db: Pick<Db, "select" | "transaction">,
  input: {
    companyId: string;
    issueId: string;
    claimingRunId: string;
    isLive: (runId: string) => boolean;
    isTerminal: (status: string | null | undefined) => boolean;
    now?: Date;
  },
): Promise<RoutineSlotConflictRecovery> {
  const claiming = await readClaimingRoutine(db, input.companyId, input.issueId);
  if (claiming) {
    const [routine] = await db
      .select({ status: routines.status })
      .from(routines)
      .where(and(eq(routines.companyId, input.companyId), sql`${routines.id}::text = ${claiming.originId}`));
    if (routine?.status === "archived") return { action: "cancel", reason: "its routine is archived" };
  }
  const released = await db.transaction((tx) => releaseIdleRoutineExecutionSlots(tx as unknown as Db, input));
  if (released.length > 0) return { action: "released", released };
  return { action: "wait", holderKey: await readRoutineSlotHolderKey(db, input.companyId, input.issueId) };
}
