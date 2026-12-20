import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { ORPHANED_TEMP_DIR_SWEEP_INTERVAL_MS, registerOrphanedTempDirSweepWork } from "../services/orphaned-temp-dir-sweep-work.js";

const coordinators: ReturnType<typeof createDeliveryWorkCoordinator>[] = [];
afterEach(async () => { for (const c of coordinators.splice(0)) await c.stop(); vi.useRealTimers(); });

describe("orphaned temp dir sweep work (#209)", () => {
  it("sweeps on startup and again every interval, without database queries", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async () => [{ xid: "1", status: "committed" }]);
    const owner = installDatabaseWorkSignals({ execute, async transaction(cb: (tx: any) => Promise<any>) { return cb({ execute }); } });
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, canReconcile: () => false, onError: vi.fn() });
    coordinators.push(coordinator);
    const sweep = vi.fn(async () => ({ removed: ["/tmp/paperclip-workspace-baseline-x"], kept: 1, failed: 0 }));

    const work = registerOrphanedTempDirSweepWork(coordinator, () => true, sweep);
    await work.ready;
    expect(sweep).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(ORPHANED_TEMP_DIR_SWEEP_INTERVAL_MS - 60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    await work.stop();
  });

  it("does not sweep while the scheduler is stopped", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async () => [{ xid: "1", status: "committed" }]);
    const owner = installDatabaseWorkSignals({ execute, async transaction(cb: (tx: any) => Promise<any>) { return cb({ execute }); } });
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, canReconcile: () => false, onError: vi.fn() });
    coordinators.push(coordinator);
    const sweep = vi.fn(async () => ({ removed: [], kept: 0, failed: 0 }));
    const work = registerOrphanedTempDirSweepWork(coordinator, () => false, sweep);
    await work.ready;
    expect(sweep).not.toHaveBeenCalled();
    await work.stop();
  });
});
