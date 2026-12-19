import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  autoUpdateReleaseTag,
  isForbiddenAutoUpdateRepo,
  localDayKey,
  nextAutoUpdateCheckAt,
  type AutoUpdateCheckOutcome,
  type AutoUpdateCheckRecord,
  type AutoUpdateRequest,
  type AutoUpdateSettings,
  type AutoUpdateTrigger,
  type InstalledPayloadSummary,
  type InstanceMaintenanceStatus,
} from "@paperclipai/shared";
import {
  readAutoUpdateChecks,
  readAutoUpdateRequest,
  readAutoUpdateRuns,
  readBackupRuns,
  readJsonFile,
  upsertHistoryRecord,
  writeJsonFileAtomic,
  type MaintenancePaths,
} from "@paperclipai/shared/auto-update-files";

/** Minimum time between GitHub lookups for the scheduled check. */
const GITHUB_CHECK_INTERVAL_MS = 15 * 60 * 1000;
/** A request older than this with no runner pickup means the runner is not installed or not running. */
const RUNNER_STALE_AFTER_MS = 10 * 60 * 1000;
/** Re-record an unchanged scheduler outcome at most this often, so the history stays readable. */
const CHECK_RECORD_DEDUPE_MS = 6 * 60 * 60 * 1000;
/**
 * While an update is pending or the runner is applying one, the runner waits
 * on a fresh `server-activity.json` (it trusts it for 3 minutes), and a due
 * scheduled check re-tests the idle gate: tick this often then.
 */
const ACTIVE_TICK_INTERVAL_MS = 60 * 1000;
/** A runner record still `running` after this long is abandoned; stop refreshing activity for it. */
const RUNNER_ACTIVE_FOR_MS = 6 * 60 * 60 * 1000;

type FetchLike = (input: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

type Logger = {
  info: (details: object, message: string) => void;
  warn: (details: object, message: string) => void;
};

export type AutoUpdateServiceOptions = {
  paths: MaintenancePaths;
  /** Paperclip home (`~/.paperclip`); the managed install manifest lives in `cli/install.json`. */
  paperclipHome: string;
  getSettings: () => Promise<AutoUpdateSettings>;
  countActiveRuns: () => Promise<number>;
  backups: { enabled: boolean; intervalMinutes: number | null };
  fetchImpl?: FetchLike;
  now?: () => Date;
  githubToken?: string | null;
  logger?: Logger;
  /** Called after a request is written, so the scheduler re-reads `nextTickAt`. */
  onRequest?: () => void;
};

type InstallManifestLike = {
  source?: unknown;
  version?: unknown;
  repo?: unknown;
  ref?: unknown;
  sha?: unknown;
  installedAt?: unknown;
  previous?: unknown;
};

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function readInstalledPayload(paperclipHome: string): InstalledPayloadSummary | null {
  const manifest = readJsonFile<InstallManifestLike>(path.join(paperclipHome, "cli", "install.json"));
  if (!manifest || !str(manifest.version)) return null;
  const previous = Array.isArray(manifest.previous) ? (manifest.previous as InstallManifestLike[]) : [];
  return {
    source: str(manifest.source) ?? "unknown",
    version: str(manifest.version)!,
    repo: str(manifest.repo),
    ref: str(manifest.ref),
    sha: str(manifest.sha),
    installedAt: str(manifest.installedAt),
    previous: previous
      .filter((entry) => str(entry.version))
      .map((entry) => ({ version: str(entry.version)!, sha: str(entry.sha), installedAt: str(entry.installedAt) })),
  };
}

export function createAutoUpdateService(options: AutoUpdateServiceOptions) {
  const now = options.now ?? (() => new Date());
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  let lastGitHubLookupAt = 0;
  let ticking = false;

  async function github(pathname: string): Promise<{ ok: boolean; status: number; body: unknown }> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "paperclip-auto-update",
    };
    if (options.githubToken) headers.Authorization = `Bearer ${options.githubToken}`;
    const response = await fetchImpl(`https://api.github.com${pathname}`, { headers, signal: AbortSignal.timeout(15_000) });
    let body: unknown = null;
    try { body = await response.json(); } catch { body = null; }
    return { ok: response.ok, status: response.status, body };
  }

  async function resolveHead(settings: AutoUpdateSettings): Promise<string> {
    const result = await github(`/repos/${settings.repo}/commits/${encodeURIComponent(settings.branch)}`);
    const sha = (result.body as { sha?: unknown } | null)?.sha;
    if (!result.ok || typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) {
      throw new Error(`GitHub could not resolve ${settings.repo}@${settings.branch} (HTTP ${result.status}).`);
    }
    return sha.toLowerCase();
  }

  async function hasPublishedPayload(repo: string, sha: string): Promise<boolean> {
    const result = await github(`/repos/${repo}/releases/tags/${autoUpdateReleaseTag(sha)}`);
    if (result.status === 404) return false;
    if (!result.ok) throw new Error(`GitHub release lookup failed (HTTP ${result.status}).`);
    const assets = (result.body as { assets?: Array<{ name?: unknown }> } | null)?.assets ?? [];
    const names = assets.map((asset) => (typeof asset.name === "string" ? asset.name : ""));
    return names.some((name) => /^paperclip-payload-.+\.tar\.gz$/.test(name))
      && names.some((name) => /^paperclip-payload-.+\.tar\.gz\.sha256$/.test(name));
  }

  function recordCheck(record: AutoUpdateCheckRecord, force: boolean): AutoUpdateCheckRecord {
    const last = readAutoUpdateChecks(options.paths)[0];
    const unchanged = last
      && last.outcome === record.outcome
      && last.headSha === record.headSha
      && last.trigger === record.trigger
      && Date.parse(record.checkedAt) - Date.parse(last.checkedAt) < CHECK_RECORD_DEDUPE_MS;
    if (!force && unchanged) return last;
    upsertHistoryRecord(options.paths.checks, record, (entry) => `${entry.checkedAt}:${entry.trigger}`);
    return record;
  }

  function writeRequest(settings: AutoUpdateSettings, trigger: AutoUpdateTrigger, targetSha: string): AutoUpdateRequest {
    const request: AutoUpdateRequest = {
      id: randomUUID(),
      requestedAt: now().toISOString(),
      trigger,
      repo: settings.repo,
      branch: settings.branch,
      targetSha,
    };
    writeJsonFileAtomic(options.paths.request, request);
    options.onRequest?.();
    return request;
  }

  /**
   * Resolve the branch head, require a published payload, and write a
   * request for the runner. Scheduled checks also require an idle instance;
   * the runner waits for idle again right before it restarts.
   */
  async function check(trigger: AutoUpdateTrigger): Promise<AutoUpdateCheckRecord> {
    const settings = await options.getSettings();
    const installed = readInstalledPayload(options.paperclipHome);
    const base = {
      checkedAt: now().toISOString(),
      trigger,
      repo: settings.repo,
      branch: settings.branch,
      currentSha: installed?.sha ?? null,
      headSha: null as string | null,
      activeRunCount: null as number | null,
      message: null as string | null,
    };
    const finish = (outcome: AutoUpdateCheckOutcome, extra: Partial<AutoUpdateCheckRecord> = {}) =>
      recordCheck({ ...base, ...extra, outcome }, trigger === "manual");
    if (isForbiddenAutoUpdateRepo(settings.repo)) {
      return finish("error", { message: "Auto-update never follows the upstream repository." });
    }
    if (!installed) {
      return finish("not_managed", { message: "No managed install (cli/install.json) was found. Install with `paperclipai install --repo <repo> --ref <branch>`." });
    }
    try {
      lastGitHubLookupAt = Date.now();
      const headSha = await resolveHead(settings);
      base.headSha = headSha;
      if (installed.sha === headSha) return finish("up_to_date");
      if (!(await hasPublishedPayload(settings.repo, headSha))) {
        return finish("release_missing", { message: `Release ${autoUpdateReleaseTag(headSha)} is not published yet.` });
      }
      const activeRunCount = await options.countActiveRuns();
      base.activeRunCount = activeRunCount;
      if (trigger === "scheduled" && activeRunCount > 0) {
        return finish("waiting_for_idle", { message: `${activeRunCount} run(s) active; retrying until the instance is idle.` });
      }
      if (readAutoUpdateRequest(options.paths)) {
        return finish("requested", { message: "An update request is already pending." });
      }
      const request = writeRequest(settings, trigger, headSha);
      options.logger?.info({ requestId: request.id, targetSha: headSha, trigger }, "auto-update requested");
      return finish("requested", { message: `Requested update to ${headSha.slice(0, 12)}.` });
    } catch (error) {
      return finish("error", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  function lastCompletedScheduledDay(): string | null {
    const done = readAutoUpdateChecks(options.paths).find(
      (entry) => entry.trigger === "scheduled" && (entry.outcome === "up_to_date" || entry.outcome === "requested"),
    );
    return done ? localDayKey(new Date(done.checkedAt)) : null;
  }

  function writeServerActivity(activeRunCount: number) {
    writeJsonFileAtomic(options.paths.serverActivity, {
      updatedAt: now().toISOString(),
      pid: process.pid,
      activeRunCount,
    });
  }

  /** Called every minute: refresh the activity heartbeat and run the daily check when due. */
  async function tick(): Promise<AutoUpdateCheckRecord | null> {
    if (ticking) return null;
    ticking = true;
    try {
      writeServerActivity(await options.countActiveRuns());
      const settings = await options.getSettings();
      if (!settings.enabled) return null;
      if (readAutoUpdateRequest(options.paths)) return null;
      const current = now();
      if (nextAutoUpdateCheckAt(settings.time, current, lastCompletedScheduledDay()).getTime() > current.getTime()) return null;
      if (Date.now() - lastGitHubLookupAt < GITHUB_CHECK_INTERVAL_MS) {
        // Between GitHub lookups only the idle gate can change; re-test it cheaply.
        const last = readAutoUpdateChecks(options.paths)[0];
        if (last?.outcome !== "waiting_for_idle" || (await options.countActiveRuns()) > 0) return null;
      }
      return await check("scheduled");
    } finally {
      ticking = false;
    }
  }

  async function getStatus(): Promise<InstanceMaintenanceStatus> {
    const settings = await options.getSettings();
    const current = now();
    const pendingRequest = readAutoUpdateRequest(options.paths);
    const runs = readAutoUpdateRuns(options.paths);
    const checks = readAutoUpdateChecks(options.paths);
    const pickedUp = pendingRequest ? runs.some((run) => run.requestId === pendingRequest.id) : false;
    return {
      serverTime: current.toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      autoUpdate: {
        settings,
        installed: readInstalledPayload(options.paperclipHome),
        pendingRequest,
        runnerStale: Boolean(
          pendingRequest && !pickedUp && current.getTime() - Date.parse(pendingRequest.requestedAt) > RUNNER_STALE_AFTER_MS,
        ),
        nextCheckAt: settings.enabled
          ? nextAutoUpdateCheckAt(settings.time, current, lastCompletedScheduledDay()).toISOString()
          : null,
        lastCheck: checks[0] ?? null,
        checks,
        runs,
      },
      backups: {
        enabled: options.backups.enabled,
        intervalMinutes: options.backups.intervalMinutes,
        runs: readBackupRuns(options.paths),
      },
    };
  }

  function updateInProgress(current: Date): boolean {
    if (readAutoUpdateRequest(options.paths)) return true;
    const latest = readAutoUpdateRuns(options.paths)[0];
    return latest?.status === "running"
      && current.getTime() - Date.parse(latest.startedAt) < RUNNER_ACTIVE_FOR_MS;
  }

  /**
   * When the next `tick` is due, or null when none is (auto-update disabled
   * and no update in progress). The server schedules ticks from this deadline
   * through its maintenance scheduler instead of polling, so an idle instance
   * with auto-update off stays quiet.
   */
  async function nextTickAt(): Promise<number | null> {
    const current = now();
    const soon = current.getTime() + ACTIVE_TICK_INTERVAL_MS;
    if (updateInProgress(current)) return soon;
    const settings = await options.getSettings();
    if (!settings.enabled) return null;
    const due = nextAutoUpdateCheckAt(settings.time, current, lastCompletedScheduledDay()).getTime();
    if (due > current.getTime()) return due;
    // Due but not completed today: re-test the idle gate each minute, else
    // wait for the next GitHub lookup slot.
    if (readAutoUpdateChecks(options.paths)[0]?.outcome === "waiting_for_idle") return soon;
    return Math.max(soon, current.getTime() + (lastGitHubLookupAt + GITHUB_CHECK_INTERVAL_MS - Date.now()));
  }

  return { check, tick, getStatus, nextTickAt };
}

export type AutoUpdateService = ReturnType<typeof createAutoUpdateService>;
