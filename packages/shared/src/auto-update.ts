import { z } from "zod";

/**
 * Native auto-update and maintenance history.
 *
 * The server owns the schedule (when to check, whether an update is
 * available, whether the instance is idle) and writes a request file. A
 * minimal supervisor-owned runner (`paperclipai auto-update run`, started by a
 * systemd path unit) consumes the request, installs the payload, restarts the
 * service, validates `/api/health`, rolls back on failure, and records the
 * outcome. Both sides talk only through JSON files in the instance
 * `maintenance/` directory (see `auto-update-files.ts`).
 */

export const AUTO_UPDATE_DEFAULT_REPO = "ControleOnline/paperclip";
export const AUTO_UPDATE_DEFAULT_BRANCH = "controleonline";
export const AUTO_UPDATE_DEFAULT_TIME = "04:00";
/** Repositories auto-update must never follow (the upstream project). */
export const AUTO_UPDATE_FORBIDDEN_REPOS = ["paperclipai/paperclip"] as const;

export interface AutoUpdateSettings {
  enabled: boolean;
  /** GitHub `owner/name` repository to follow. */
  repo: string;
  /** Branch whose head is installed. */
  branch: string;
  /** Daily check time, `HH:MM` in the server's local time zone. */
  time: string;
}

export const DEFAULT_AUTO_UPDATE_SETTINGS: AutoUpdateSettings = {
  enabled: false,
  repo: AUTO_UPDATE_DEFAULT_REPO,
  branch: AUTO_UPDATE_DEFAULT_BRANCH,
  time: AUTO_UPDATE_DEFAULT_TIME,
};

export function isForbiddenAutoUpdateRepo(repo: string): boolean {
  const normalized = repo.trim().toLowerCase();
  return AUTO_UPDATE_FORBIDDEN_REPOS.some((forbidden) => forbidden === normalized);
}

export const autoUpdateSettingsSchema = z.object({
  enabled: z.boolean().default(DEFAULT_AUTO_UPDATE_SETTINGS.enabled),
  repo: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be an owner/name GitHub repository")
    .refine((repo) => !isForbiddenAutoUpdateRepo(repo), "Auto-update never follows the upstream repository")
    .default(DEFAULT_AUTO_UPDATE_SETTINGS.repo),
  branch: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9._/-]+$/, "branch contains unsupported characters")
    .refine((branch) => !branch.startsWith("-") && !branch.includes(".."), "invalid branch name")
    .default(DEFAULT_AUTO_UPDATE_SETTINGS.branch),
  time: z
    .string()
    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "time must be HH:MM (24h)")
    .default(DEFAULT_AUTO_UPDATE_SETTINGS.time),
});

export type AutoUpdateTrigger = "scheduled" | "manual";

/** Written by the server, consumed (deleted) by the runner. */
export interface AutoUpdateRequest {
  id: string;
  requestedAt: string;
  trigger: AutoUpdateTrigger;
  repo: string;
  branch: string;
  targetSha: string;
}

export type AutoUpdateRunStatus =
  | "running"
  | "succeeded"
  | "no_change"
  | "failed"
  | "rolled_back"
  | "skipped";

/** Written by the runner; one record per consumed request. */
export interface AutoUpdateRunRecord {
  id: string;
  requestId: string | null;
  trigger: AutoUpdateTrigger;
  repo: string;
  branch: string;
  status: AutoUpdateRunStatus;
  /** Last phase reached: installing, waiting_for_idle, restarting, validating, rolling_back, done. */
  phase: string;
  startedAt: string;
  finishedAt: string | null;
  fromSha: string | null;
  toSha: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  restarted: boolean;
  message: string | null;
}

export type AutoUpdateCheckOutcome =
  | "up_to_date"
  | "requested"
  | "waiting_for_idle"
  | "release_missing"
  | "not_managed"
  | "error";

/** Written by the server scheduler; deduplicated, newest first. */
export interface AutoUpdateCheckRecord {
  checkedAt: string;
  trigger: AutoUpdateTrigger;
  outcome: AutoUpdateCheckOutcome;
  repo: string;
  branch: string;
  currentSha: string | null;
  headSha: string | null;
  activeRunCount: number | null;
  message: string | null;
}

export interface BackupRunRecord {
  id: string;
  trigger: string;
  status: "succeeded" | "failed";
  startedAt: string;
  finishedAt: string;
  backupFile: string | null;
  sizeBytes: number | null;
  /** Backups removed by the retention policy in this run. */
  prunedCount: number | null;
  message: string | null;
}

export interface InstalledPayloadSummary {
  source: string;
  version: string;
  repo: string | null;
  ref: string | null;
  sha: string | null;
  installedAt: string | null;
  previous: Array<{ version: string; sha: string | null; installedAt: string | null }>;
}

export interface InstanceMaintenanceStatus {
  serverTime: string;
  timeZone: string;
  autoUpdate: {
    settings: AutoUpdateSettings;
    installed: InstalledPayloadSummary | null;
    pendingRequest: AutoUpdateRequest | null;
    /** True when a request has waited long enough that the runner is probably not installed. */
    runnerStale: boolean;
    nextCheckAt: string | null;
    lastCheck: AutoUpdateCheckRecord | null;
    checks: AutoUpdateCheckRecord[];
    runs: AutoUpdateRunRecord[];
  };
  backups: {
    enabled: boolean;
    intervalMinutes: number | null;
    runs: BackupRunRecord[];
  };
}

/** Release tag the fork CI publishes for a commit. */
export function autoUpdateReleaseTag(sha: string): string {
  return `payload-${sha.slice(0, 12).toLowerCase()}`;
}

/**
 * Next local time the daily check is due, given the last day a scheduled
 * check completed (`YYYY-MM-DD`, local).
 */
export function nextAutoUpdateCheckAt(time: string, now: Date, lastCompletedLocalDay: string | null): Date {
  const [hours, minutes] = time.split(":").map((part) => Number.parseInt(part, 10));
  const due = new Date(now);
  due.setHours(hours ?? 0, minutes ?? 0, 0, 0);
  // Already done today: the next slot is tomorrow. Otherwise today's slot,
  // which may already be in the past (a check is then due immediately).
  if (lastCompletedLocalDay === localDayKey(now)) due.setDate(due.getDate() + 1);
  return due;
}

export function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
