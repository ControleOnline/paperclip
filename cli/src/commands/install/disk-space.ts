import fs from "node:fs";

/** A payload takes ~3.5 GB on disk; the download/extract or source build needs headroom on top. */
const DEFAULT_UPDATE_MIN_FREE_GB = 6;

/**
 * Refuse to start downloading or building a payload when the payload root does
 * not have enough free space: a half-written payload on a full disk takes the
 * whole host down. PAPERCLIP_UPDATE_MIN_FREE_GB overrides the threshold (0 disables it).
 */
export function assertFreeDiskSpace(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
  statfs: (target: string) => { bavail: number | bigint; bsize: number | bigint } = fs.statfsSync,
): void {
  const configured = Number.parseFloat(env.PAPERCLIP_UPDATE_MIN_FREE_GB ?? "");
  const minGb = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_UPDATE_MIN_FREE_GB;
  if (minGb === 0) return;
  const stats = statfs(directory);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const requiredBytes = minGb * 1024 ** 3;
  if (freeBytes < requiredBytes) {
    throw new Error(`Not enough free disk space for the update: ${(freeBytes / 1024 ** 3).toFixed(1)} GB free at ${directory}, at least ${minGb} GB required (a payload takes several GB). Free disk space or set PAPERCLIP_UPDATE_MIN_FREE_GB.`);
  }
}
