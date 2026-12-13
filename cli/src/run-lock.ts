import fs from "node:fs";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "./config/home.js";

export const PAPERCLIP_RUN_LOCK_FILENAME = "run.lock";

export class PaperclipAlreadyRunningError extends Error {
  constructor(
    readonly instanceId: string,
    readonly ownerPid: number,
  ) {
    super(`Paperclip instance '${instanceId}' is already running (pid ${ownerPid}). Stop it before starting another server.`);
    this.name = "PaperclipAlreadyRunningError";
  }
}

export type RunLock = { release(): void };

export function resolveRunLockPath(instanceId?: string): string {
  return path.join(resolvePaperclipInstanceRoot(instanceId), PAPERCLIP_RUN_LOCK_FILENAME);
}

export function isLivePaperclipProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  // After a reboot the recorded pid can belong to an unrelated process.
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("paperclip");
  } catch {
    return true;
  }
}

function readOwnerPid(lockPath: string): number | null {
  try {
    const pid = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Hold one lock per instance for the life of `paperclipai run`, whichever
 * service manager (or none) started it. A lock left by a dead process is
 * replaced; a lock held by a live server refuses the start.
 */
export function acquireRunLock(
  instanceId: string,
  options: { lockPath?: string; isOwnerAlive?: (pid: number) => boolean } = {},
): RunLock {
  const lockPath = options.lockPath ?? resolveRunLockPath(instanceId);
  const isOwnerAlive = options.isOwnerAlive ?? isLivePaperclipProcess;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  // Linking a fully written file is atomic, so a reader never sees an empty lock.
  const candidatePath = `${lockPath}.${process.pid}.tmp`;
  fs.writeFileSync(candidatePath, `${process.pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.linkSync(candidatePath, lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const ownerPid = readOwnerPid(lockPath);
        if (ownerPid !== null && ownerPid !== process.pid && isOwnerAlive(ownerPid)) {
          throw new PaperclipAlreadyRunningError(instanceId, ownerPid);
        }
        fs.rmSync(lockPath, { force: true });
        continue;
      }

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off("exit", release);
        if (readOwnerPid(lockPath) === process.pid) fs.rmSync(lockPath, { force: true });
      };
      process.on("exit", release);
      return { release };
    }
    throw new Error(`Could not acquire the run lock at ${lockPath}.`);
  } finally {
    fs.rmSync(candidatePath, { force: true });
  }
}
