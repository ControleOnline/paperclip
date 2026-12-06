import { and, eq, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { finishedLegacyControllerOwnerStamp } from "./legacy-controller-lease.js";
import { proveOwnerGone } from "./owner-proof.js";

type Run = typeof heartbeatRuns.$inferSelect;

/**
 * A cancelled legacy run that nothing still drives can never produce the stop
 * proof an agent Stop waits for (`legacy_stop_unproven`). It recorded no
 * process, its controller lease is gone, this process is not executing it,
 * and its recorded controller is not proven alive elsewhere. The Stop settles
 * such a run itself, so an orphan cannot keep a pause pending forever.
 *
 * `locallyIdle` must answer from this process's in-memory executions.
 */
export async function settleOrphanedLegacyStop(db: Db, run: Run, locallyIdle: (runId: string) => boolean,
  now = new Date()): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || !run.startedAt) return false;
  if (run.processPid || run.processGroupId) return false;
  if ((run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state === "acknowledged") return false;
  if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > now) return false;
  if (!locallyIdle(run.id)) return false;
  const owner = finishedLegacyControllerOwnerStamp(run);
  if (owner) {
    const proof = await proveOwnerGone(owner);
    // Another live controller may still unwind this Stop. This process's own
    // controller is idle for the run (checked above), so it owns nothing here.
    if (proof.verdict === "alive" && proof.reason !== "current_process") return false;
  }
  if (!locallyIdle(run.id)) return false;
  const settledAt = now.toISOString();
  const updated = await db.update(heartbeatRuns).set({
    executionStage: "settled",
    controllerLeaseExpiresAt: null,
    resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
      executionCancellation: { state: "acknowledged", acknowledgedAt: settledAt, orphaned: true },
      orphanedStopSettlement: { settledAt, reason: "no_live_execution" },
    })}::jsonb`,
  }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.status, "cancelled"), eq(heartbeatRuns.runtimeMode, "legacy"),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId),
    sql`${heartbeatRuns.controllerLeaseExpiresAt} is not distinct from ${run.controllerLeaseExpiresAt?.toISOString() ?? null}::timestamptz`,
  )).returning({ id: heartbeatRuns.id });
  return updated.length === 1;
}
