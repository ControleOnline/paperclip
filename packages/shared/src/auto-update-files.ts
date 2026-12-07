import fs from "node:fs";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "./home-paths.js";
import type {
  AutoUpdateCheckRecord,
  AutoUpdateRequest,
  AutoUpdateRunRecord,
  BackupRunRecord,
} from "./auto-update.js";

/**
 * File protocol between the Paperclip server and the auto-update runner.
 * Node-only; import as `@paperclipai/shared/auto-update-files`.
 *
 * Every file has a single writer:
 * - request.json        server writes, runner deletes when it starts
 * - server-activity.json server (active run count heartbeat, read by the runner)
 * - checks.json         server (scheduler decisions)
 * - backup-runs.json    server (database backup + retention runs)
 * - runs.json           runner (update runs)
 */
export const MAINTENANCE_DIRNAME = "maintenance";
export const AUTO_UPDATE_REQUEST_FILENAME = "auto-update-request.json";
export const AUTO_UPDATE_RUNS_FILENAME = "auto-update-runs.json";
export const AUTO_UPDATE_CHECKS_FILENAME = "auto-update-checks.json";
export const SERVER_ACTIVITY_FILENAME = "server-activity.json";
export const BACKUP_RUNS_FILENAME = "backup-runs.json";
export const MAINTENANCE_HISTORY_LIMIT = 30;

export interface ServerActivitySnapshot {
  updatedAt: string;
  pid: number;
  activeRunCount: number;
}

export interface MaintenancePaths {
  dir: string;
  request: string;
  runs: string;
  checks: string;
  serverActivity: string;
  backupRuns: string;
}

export function resolveMaintenancePaths(input: { instanceRoot?: string; instanceId?: string; homeDir?: string } = {}): MaintenancePaths {
  const root = input.instanceRoot ?? resolvePaperclipInstanceRoot({ instanceId: input.instanceId, homeDir: input.homeDir });
  const dir = path.join(root, MAINTENANCE_DIRNAME);
  return {
    dir,
    request: path.join(dir, AUTO_UPDATE_REQUEST_FILENAME),
    runs: path.join(dir, AUTO_UPDATE_RUNS_FILENAME),
    checks: path.join(dir, AUTO_UPDATE_CHECKS_FILENAME),
    serverActivity: path.join(dir, SERVER_ACTIVITY_FILENAME),
    backupRuns: path.join(dir, BACKUP_RUNS_FILENAME),
  };
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function writeJsonFileAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

function readList<T>(filePath: string): T[] {
  const value = readJsonFile<unknown>(filePath);
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Insert (or replace by `key`) a record at the head of a capped, newest-first list. */
export function upsertHistoryRecord<T>(
  filePath: string,
  record: T,
  key: (entry: T) => string,
  limit = MAINTENANCE_HISTORY_LIMIT,
): T[] {
  const id = key(record);
  const next = [record, ...readList<T>(filePath).filter((entry) => key(entry) !== id)].slice(0, limit);
  writeJsonFileAtomic(filePath, next);
  return next;
}

export function readAutoUpdateRequest(paths: MaintenancePaths): AutoUpdateRequest | null {
  return readJsonFile<AutoUpdateRequest>(paths.request);
}

export function readAutoUpdateRuns(paths: MaintenancePaths): AutoUpdateRunRecord[] {
  return readList<AutoUpdateRunRecord>(paths.runs);
}

export function readAutoUpdateChecks(paths: MaintenancePaths): AutoUpdateCheckRecord[] {
  return readList<AutoUpdateCheckRecord>(paths.checks);
}

export function readBackupRuns(paths: MaintenancePaths): BackupRunRecord[] {
  return readList<BackupRunRecord>(paths.backupRuns);
}

export function readServerActivity(paths: MaintenancePaths): ServerActivitySnapshot | null {
  return readJsonFile<ServerActivitySnapshot>(paths.serverActivity);
}
