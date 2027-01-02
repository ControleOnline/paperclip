import { readlinkSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Paperclip-owned temp directories that a live run releases on completion.
 * An interrupted run (restart, lost lease, cancel, kill) never releases them,
 * so the server sweeps the ones whose owner is gone (ControleOnline fork #209).
 */
export const PAPERCLIP_OWNED_TEMP_PREFIXES = [
  "paperclip-workspace-baseline-",
  "paperclip-workspace-manifest-",
  "paperclip-acpx-skills-",
] as const;

export const OWNED_TEMP_DIR_MARKER = ".paperclip-owner.json";

/** Longer than any run; a dir whose owner PID is still alive is kept until then (guards PID reuse). */
export const OWNED_TEMP_DIR_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Unmarked dirs (created before the marker existed) are only swept once this old. */
export const UNMARKED_TEMP_DIR_GRACE_MS = 24 * 60 * 60 * 1000;

interface OwnerMarker { pid: number; processStartedAt: number; createdAt: number; pidNamespace?: string | null }

/** PID liveness is only meaningful inside one PID namespace (sandboxes use `--unshare-pid`). */
export function currentPidNamespace(): string | null {
  try { return readlinkSync("/proc/self/ns/pid"); } catch { return null; }
}

// Process-wide (shared by worker threads), so a snapshot thread marks its dirs
// with the same identity as the main thread.
function processStartedAt(): number { return Math.round(Date.now() - process.uptime() * 1000); }
// Two readings of the same process start differ only by clock jitter.
const SAME_PROCESS_TOLERANCE_MS = 5_000;

/** Creates a temp dir under `os.tmpdir()` that records the owning process. */
export async function createOwnedTempDir(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    const marker: OwnerMarker = {
      pid: process.pid, processStartedAt: processStartedAt(), createdAt: Date.now(), pidNamespace: currentPidNamespace(),
    };
    await fs.writeFile(path.join(directory, OWNED_TEMP_DIR_MARKER), JSON.stringify(marker), { mode: 0o600 });
    return directory;
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function readMarker(directory: string): Promise<OwnerMarker | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(directory, OWNED_TEMP_DIR_MARKER), "utf8")) as Partial<OwnerMarker>;
    return Number.isInteger(parsed.pid) && Number.isFinite(parsed.createdAt) && Number.isFinite(parsed.processStartedAt)
      ? parsed as OwnerMarker : null;
  } catch { return null; }
}

export interface OwnedTempDirSweepResult { removed: string[]; kept: number; failed: number }

/**
 * Removes Paperclip-owned temp dirs whose owner process is gone. A dir owned
 * by this process or by another live process is kept (a runner can outlive a
 * controller restart). A dir marked with this PID but an earlier process start
 * belongs to a previous incarnation (containers reuse PIDs) and is orphaned.
 * Unmarked dirs, and dirs from another PID namespace, fall back to age only.
 */
export async function sweepOrphanedOwnedTempDirs(options: {
  tmpRoot?: string;
  now?: number;
  isProcessAlive?: (pid: number) => boolean;
  maxAgeMs?: number;
  unmarkedGraceMs?: number;
  pidNamespace?: string | null;
} = {}): Promise<OwnedTempDirSweepResult> {
  const tmpRoot = options.tmpRoot ?? os.tmpdir();
  const now = options.now ?? Date.now();
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const maxAgeMs = options.maxAgeMs ?? OWNED_TEMP_DIR_MAX_AGE_MS;
  const unmarkedGraceMs = options.unmarkedGraceMs ?? UNMARKED_TEMP_DIR_GRACE_MS;
  const selfStartedAt = processStartedAt();
  const selfNamespace = options.pidNamespace === undefined ? currentPidNamespace() : options.pidNamespace;
  const result: OwnedTempDirSweepResult = { removed: [], kept: 0, failed: 0 };
  let entries: import("node:fs").Dirent[];
  try { entries = await fs.readdir(tmpRoot, { withFileTypes: true }); }
  catch { return result; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !PAPERCLIP_OWNED_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const directory = path.join(tmpRoot, entry.name);
    try {
      const marker = await readMarker(directory);
      let orphaned: boolean;
      if (marker) {
        const age = now - marker.createdAt;
        const foreignNamespace = Boolean(marker.pidNamespace && selfNamespace && marker.pidNamespace !== selfNamespace);
        if (foreignNamespace) {
          orphaned = age > unmarkedGraceMs;
        } else if (marker.pid === process.pid) {
          // This process's own live snapshots are released by their owner, never swept.
          orphaned = Math.abs(marker.processStartedAt - selfStartedAt) > SAME_PROCESS_TOLERANCE_MS;
        } else {
          orphaned = !isAlive(marker.pid) || age > maxAgeMs;
        }
      } else {
        orphaned = now - (await fs.stat(directory)).mtimeMs > unmarkedGraceMs;
      }
      if (!orphaned) { result.kept++; continue; }
      await fs.rm(directory, { recursive: true, force: true });
      result.removed.push(directory);
    } catch { result.failed++; }
  }
  return result;
}
