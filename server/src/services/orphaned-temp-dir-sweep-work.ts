import { sweepOrphanedOwnedTempDirs } from "@paperclipai/adapter-utils/owned-temp-dir";
import { logger } from "../middleware/logger.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

export const ORPHANED_TEMP_DIR_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * ControleOnline fork (#209): interrupted runs never release their
 * `paperclip-workspace-baseline-*` (and other owner-marked) temp dirs. Sweep the
 * ones whose owner process is gone on startup and every 6 hours. The sweep only
 * reads the temp dir, so it issues no database queries.
 */
export function registerOrphanedTempDirSweepWork(
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  canRun: () => boolean,
  sweep: typeof sweepOrphanedOwnedTempDirs = sweepOrphanedOwnedTempDirs,
) {
  let lastRunAt = 0;
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.orphanedTempDirSweep, {
    canRun,
    retryMs: 60_000,
    run: async (signal) => {
      if (signal.aborted) return;
      lastRunAt = Date.now();
      const result = await sweep().catch((err) => {
        logger.warn({ err }, "orphaned temp dir sweep failed");
        return null;
      });
      if (result && (result.removed.length > 0 || result.failed > 0)) {
        logger.info({ removed: result.removed.length, kept: result.kept, failed: result.failed },
          "swept orphaned paperclip temp dirs");
      }
    },
    next: async () => lastRunAt + ORPHANED_TEMP_DIR_SWEEP_INTERVAL_MS,
  });
}
