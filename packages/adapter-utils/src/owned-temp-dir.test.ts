import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OWNED_TEMP_DIR_MARKER, createOwnedTempDir, currentPidNamespace, sweepOrphanedOwnedTempDirs } from "./owned-temp-dir.js";
import { captureDirectorySnapshot, disposeDirectorySnapshot } from "./workspace-restore-merge.js";

const HOUR = 60 * 60 * 1000;
const selfStartedAt = () => Math.round(Date.now() - process.uptime() * 1000);

describe("orphaned paperclip temp dir sweep (#209)", () => {
  let tmpRoot: string;
  beforeEach(async () => { tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "owned-temp-dir-test-")); });
  afterEach(async () => { await fs.rm(tmpRoot, { recursive: true, force: true }); });

  async function dir(name: string, marker?: object) {
    const directory = path.join(tmpRoot, name);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "paths.sqlite"), "x");
    if (marker) await fs.writeFile(path.join(directory, OWNED_TEMP_DIR_MARKER), JSON.stringify(marker));
    return directory;
  }
  const exists = (p: string) => fs.stat(p).then(() => true, () => false);

  it("removes the dir of an interrupted run and keeps the dir of a live run", async () => {
    const now = Date.now();
    const deadOwner = await dir("paperclip-workspace-baseline-dead", { pid: 4_000_001, processStartedAt: now - HOUR, createdAt: now - HOUR });
    const liveOwner = await dir("paperclip-workspace-baseline-live", { pid: 4_000_002, processStartedAt: now - HOUR, createdAt: now - HOUR });
    const ownLive = await dir("paperclip-acpx-skills-own", { pid: process.pid, processStartedAt: selfStartedAt(), createdAt: now - 30 * 24 * HOUR });
    const previousIncarnation = await dir("paperclip-workspace-manifest-prev", { pid: process.pid, processStartedAt: selfStartedAt() - 10 * HOUR, createdAt: now - 10 * HOUR });
    const unrelated = await dir("other-tool-dir", { pid: 4_000_001, processStartedAt: 0, createdAt: 0 });

    const result = await sweepOrphanedOwnedTempDirs({ tmpRoot, now, isProcessAlive: (pid) => pid === 4_000_002, pidNamespace: null });

    expect(result.removed.sort()).toEqual([deadOwner, previousIncarnation].sort());
    expect(await exists(deadOwner)).toBe(false);
    expect(await exists(previousIncarnation)).toBe(false);
    expect(await exists(liveOwner)).toBe(true);
    expect(await exists(ownLive)).toBe(true);
    expect(await exists(unrelated)).toBe(true);
  });

  it("caps a live-PID dir at the max age (PID reuse) and ages out unmarked dirs", async () => {
    const now = Date.now();
    const stale = await dir("paperclip-workspace-baseline-stale", { pid: 4_000_002, processStartedAt: 0, createdAt: now - 8 * 24 * HOUR });
    const unmarkedOld = await dir("paperclip-workspace-baseline-legacy");
    await fs.utimes(unmarkedOld, new Date(now - 25 * HOUR), new Date(now - 25 * HOUR));
    const unmarkedFresh = await dir("paperclip-workspace-baseline-creating");

    await sweepOrphanedOwnedTempDirs({ tmpRoot, now, isProcessAlive: () => true, pidNamespace: null });

    expect(await exists(stale)).toBe(false);
    expect(await exists(unmarkedOld)).toBe(false);
    expect(await exists(unmarkedFresh)).toBe(true);
  });

  it("does not trust PID liveness across PID namespaces", async () => {
    const now = Date.now();
    const recent = await dir("paperclip-acpx-skills-sandbox", { pid: 2, processStartedAt: 0, createdAt: now - HOUR, pidNamespace: "pid:[2]" });
    const old = await dir("paperclip-acpx-skills-sandbox-old", { pid: 2, processStartedAt: 0, createdAt: now - 25 * HOUR, pidNamespace: "pid:[2]" });

    await sweepOrphanedOwnedTempDirs({ tmpRoot, now, isProcessAlive: () => false, pidNamespace: "pid:[1]" });

    expect(await exists(recent)).toBe(true);
    expect(await exists(old)).toBe(false);
  });

  it("marks real snapshot dirs with this process so a sweep keeps them until release", async () => {
    const workspace = path.join(tmpRoot, "workspace");
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, "a.txt"), "a");
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmpRoot; // keep the test off the host temp dir
    try {
      const snapshot = await captureDirectorySnapshot(workspace, { diskBacked: true });
      const [owned] = (await fs.readdir(tmpRoot)).filter((name) => name.startsWith("paperclip-workspace-baseline-"));
      const marker = JSON.parse(await fs.readFile(path.join(tmpRoot, owned, OWNED_TEMP_DIR_MARKER), "utf8"));
      expect(marker.pid).toBe(process.pid);
      expect(marker.pidNamespace).toBe(currentPidNamespace());

      const sweep = await sweepOrphanedOwnedTempDirs({ tmpRoot });
      expect(sweep.removed).toEqual([]);
      expect(snapshot.entries.has("a.txt")).toBe(true);
      await disposeDirectorySnapshot(snapshot);
      expect(await exists(path.join(tmpRoot, owned))).toBe(false);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmpdir;
    }
  });

  it("createOwnedTempDir writes the owner marker", async () => {
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmpRoot;
    const directory = await createOwnedTempDir("paperclip-workspace-manifest-").finally(() => {
      if (previousTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmpdir;
    });
    try {
      const marker = JSON.parse(await fs.readFile(path.join(directory, OWNED_TEMP_DIR_MARKER), "utf8"));
      expect(marker.pid).toBe(process.pid);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
});
