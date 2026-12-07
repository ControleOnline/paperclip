import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Command } from "commander";
import {
  AUTO_UPDATE_DEFAULT_BRANCH,
  AUTO_UPDATE_DEFAULT_REPO,
  isForbiddenAutoUpdateRepo,
  type AutoUpdateRequest,
  type AutoUpdateRunRecord,
  type AutoUpdateRunStatus,
} from "@paperclipai/shared";
import {
  readAutoUpdateRequest,
  readServerActivity,
  resolveMaintenancePaths,
  upsertHistoryRecord,
  type MaintenancePaths,
} from "@paperclipai/shared/auto-update-files";
import { resolvePaperclipInstanceId } from "../config/home.js";
import { readInstallManifest, resolveInstallStorePaths } from "../install-store.js";
import { detectServiceManager } from "../services/service-manager.js";
import { restartManagedService, waitForHealth } from "./service.js";
import { updateCommand, type UpdateOptions, type UpdateResult } from "./update.js";

const execFileAsync = promisify(execFile);

/** A server-activity heartbeat older than this is not trusted as "idle". */
const ACTIVITY_FRESH_MS = 3 * 60 * 1000;

export type AutoUpdateRunOptions = {
  instance?: string;
  restartCommand?: string;
  drainTimeoutMinutes?: string | number;
  healthTimeoutSeconds?: string | number;
  force?: boolean;
  repo?: string;
  branch?: string;
};

type RunDependencies = {
  paths: MaintenancePaths;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  update: (options: UpdateOptions, overrides: Parameters<typeof updateCommand>[1]) => Promise<UpdateResult | void>;
  runRestartCommand: (command: string) => Promise<void>;
  waitForHealth: (expectedVersion: string, timeoutMs: number) => Promise<void>;
  /** Restart through the CLI-managed service when one is active; null when there is none. */
  restartManagedServiceIfActive: (expectedVersion: string) => Promise<boolean>;
};

function positiveNumber(value: string | number | undefined, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Wait until the server reports no running agent runs. The server refreshes
 * `server-activity.json` every minute; a stale file is not trusted as idle.
 */
export async function waitForIdleInstance(
  paths: MaintenancePaths,
  timeoutMs: number,
  deps: { now: () => Date; sleep: (ms: number) => Promise<void> },
): Promise<boolean> {
  const deadline = deps.now().getTime() + timeoutMs;
  while (true) {
    const activity = readServerActivity(paths);
    const fresh = activity && deps.now().getTime() - Date.parse(activity.updatedAt) < ACTIVITY_FRESH_MS;
    if (fresh && activity.activeRunCount === 0) return true;
    if (deps.now().getTime() >= deadline) return false;
    await deps.sleep(15_000);
  }
}

class DrainTimeoutError extends Error {}

/**
 * Consume a pending auto-update request: install the payload with
 * `paperclipai update`, restart only when idle, validate /api/health and
 * roll back on failure. The outcome is recorded for the instance panel.
 */
export async function runAutoUpdate(options: AutoUpdateRunOptions, overrides: Partial<RunDependencies> = {}): Promise<AutoUpdateRunRecord | null> {
  const instanceId = resolvePaperclipInstanceId(options.instance);
  const paths = overrides.paths ?? resolveMaintenancePaths({ instanceId });
  const now = overrides.now ?? (() => new Date());
  const sleep = overrides.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const drainTimeoutMs = positiveNumber(options.drainTimeoutMinutes, 120) * 60_000;
  // Small hosts (2 GB) take a few minutes to start the server and its plugins.
  const healthTimeoutMs = positiveNumber(options.healthTimeoutSeconds, 300) * 1000;

  const request: AutoUpdateRequest | null = readAutoUpdateRequest(paths);
  if (!request && !options.force) {
    console.log("No auto-update request is pending.");
    return null;
  }
  // Consume the request first so the path unit does not retrigger.
  fs.rmSync(paths.request, { force: true });

  const manifest = readInstallManifest(resolveInstallStorePaths());
  const repo = request?.repo ?? options.repo ?? AUTO_UPDATE_DEFAULT_REPO;
  const branch = request?.branch ?? options.branch ?? AUTO_UPDATE_DEFAULT_BRANCH;
  const record: AutoUpdateRunRecord = {
    id: randomUUID(),
    requestId: request?.id ?? null,
    trigger: request?.trigger ?? "manual",
    repo,
    branch,
    status: "running",
    phase: "installing",
    startedAt: now().toISOString(),
    finishedAt: null,
    fromSha: manifest?.sha ?? null,
    toSha: request?.targetSha ?? null,
    fromVersion: manifest?.version ?? null,
    toVersion: null,
    restarted: false,
    message: null,
  };
  const save = (patch: Partial<AutoUpdateRunRecord>) => {
    Object.assign(record, patch);
    upsertHistoryRecord(paths.runs, { ...record }, (entry) => entry.id);
  };
  save({});

  const finish = (status: AutoUpdateRunStatus, message: string | null) => {
    save({ status, phase: "done", message, finishedAt: now().toISOString() });
    return { ...record };
  };

  if (isForbiddenAutoUpdateRepo(repo)) return finish("failed", "Auto-update never follows the upstream repository.");

  const runRestartCommand = overrides.runRestartCommand ?? (async (command: string) => {
    await execFileAsync("/bin/sh", ["-c", command], { maxBuffer: 4 * 1024 * 1024, timeout: 5 * 60_000 });
  });
  const checkHealth = overrides.waitForHealth ?? (async (expectedVersion: string, timeoutMs: number) => {
    await waitForHealth(instanceId, expectedVersion, timeoutMs);
  });
  const restartManagedServiceIfActive = overrides.restartManagedServiceIfActive ?? (async (expectedVersion: string) => {
    const detection = await detectServiceManager({ instanceId });
    if (!detection.supported || !(await detection.manager.status()).active) return false;
    save({ phase: "restarting" });
    await restartManagedService({ instanceId, expectedVersion, waitForDrain: true });
    return true;
  });

  let restartCalls = 0;
  let drainTimedOut = false;
  const restartActiveService = async (expectedVersion: string): Promise<boolean> => {
    restartCalls += 1;
    const isRollbackRestart = restartCalls > 1;
    if (isRollbackRestart) save({ phase: "rolling_back" });
    // The service never restarted (still on the old payload): the rollback only flips the link back.
    if (isRollbackRestart && drainTimedOut) return false;
    if (await restartManagedServiceIfActive(expectedVersion)) {
      save({ restarted: true });
      return true;
    }
    if (!options.restartCommand) return false;
    if (!isRollbackRestart) {
      save({ phase: "waiting_for_idle" });
      if (!(await waitForIdleInstance(paths, drainTimeoutMs, { now, sleep }))) {
        drainTimedOut = true;
        throw new DrainTimeoutError(`Runs were still active after ${Math.round(drainTimeoutMs / 60_000)} minutes; the restart was skipped.`);
      }
    }
    save({ phase: "restarting" });
    await runRestartCommand(options.restartCommand);
    save({ restarted: true, phase: "validating" });
    await checkHealth(expectedVersion, healthTimeoutMs);
    return true;
  };

  try {
    const update = overrides.update ?? updateCommand;
    const result = (await update({ yes: true, repo, ref: branch }, { restartActiveService })) ?? {};
    const after = readInstallManifest(resolveInstallStorePaths());
    save({ toSha: after?.sha ?? record.toSha, toVersion: after?.version ?? null });
    if (result.changed !== true) return finish("no_change", result.retracked ? `Now tracking ${repo}@${branch}.` : "Already up to date.");
    if (result.restarted !== true) {
      return finish("succeeded", "Installed; the service was not restarted (no restart command or managed service). Restart Paperclip to activate it.");
    }
    return finish("succeeded", null);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const after = readInstallManifest(resolveInstallStorePaths());
    save({ toVersion: after?.version ?? null, toSha: after?.sha ?? record.toSha });
    if (drainTimedOut) return finish("skipped", `${message} The new payload stays on disk and is reused next time.`);
    if (/rolled back/i.test(message)) return finish("rolled_back", message);
    process.exitCode = 1;
    return finish("failed", message);
  }
}

export type RunnerUnitsOptions = {
  service?: string;
  user?: string;
  envFile?: string;
  outputDir?: string;
  instance?: string;
};

/**
 * systemd units for the runner: a path unit that fires when the server writes
 * a request, a oneshot service running `paperclipai auto-update run` as the
 * Paperclip user, and a sudoers rule limited to restarting the service.
 */
export function buildRunnerUnits(input: {
  serviceName: string;
  user: string;
  requestPath: string;
  shimPath: string;
  envFile?: string;
  instanceId: string;
}): Record<string, string> {
  const unit = "paperclip-updater";
  const systemctl = "/usr/bin/systemctl";
  const restartCommand = `sudo -n ${systemctl} restart ${input.serviceName}`;
  return {
    [`${unit}.path`]: [
      "[Unit]",
      `Description=Paperclip auto-update request watcher (${input.serviceName})`,
      "",
      "[Path]",
      `PathExists=${input.requestPath}`,
      `Unit=${unit}.service`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n"),
    [`${unit}.service`]: [
      "[Unit]",
      `Description=Paperclip auto-update runner (${input.serviceName})`,
      `After=${input.serviceName}.service`,
      "",
      "[Service]",
      "Type=oneshot",
      `User=${input.user}`,
      ...(input.envFile ? [`EnvironmentFile=${input.envFile}`] : []),
      `Environment=PAPERCLIP_INSTANCE_ID=${input.instanceId}`,
      // Low-RAM hosts: keep temp files off the tmpfs.
      "Environment=TMPDIR=/var/tmp",
      `ExecStart=${input.shimPath} auto-update run --restart-command "${restartCommand}"`,
      "TimeoutStartSec=4h",
      "Nice=10",
      "",
    ].join("\n"),
    "sudoers.d/paperclip-updater": [
      `# Lets the auto-update runner restart only ${input.serviceName}.service.`,
      `${input.user} ALL=(root) NOPASSWD: ${systemctl} restart ${input.serviceName}`,
      "",
    ].join("\n"),
  };
}

export function registerAutoUpdateCommands(program: Command): void {
  const autoUpdate = program
    .command("auto-update")
    .description("Native auto-update runner (configured in Instance settings → General)");

  autoUpdate
    .command("run")
    .description("Apply a pending auto-update request: install, restart when idle, validate health, roll back on failure")
    .option("-i, --instance <id>", "Local instance id (default: default)")
    .option("--restart-command <command>", "Command that restarts a system-level Paperclip service (e.g. sudo -n systemctl restart paperclip)")
    .option("--drain-timeout-minutes <minutes>", "How long to wait for active runs before skipping the restart", "120")
    .option("--health-timeout-seconds <seconds>", "How long /api/health may take after the restart", "300")
    .option("--force", "Run even without a pending request (uses --repo/--branch)", false)
    .option("--repo <owner/name>", "Repository for --force", AUTO_UPDATE_DEFAULT_REPO)
    .option("--branch <branch>", "Branch for --force", AUTO_UPDATE_DEFAULT_BRANCH)
    .action(async (opts: AutoUpdateRunOptions) => {
      const record = await runAutoUpdate(opts);
      if (record) console.log(JSON.stringify(record, null, 2));
    });

  autoUpdate
    .command("units")
    .description("Print (or write) the systemd units and sudoers rule for the auto-update runner")
    .option("-i, --instance <id>", "Local instance id (default: default)")
    .option("--service <name>", "systemd service running Paperclip", "paperclip")
    .option("--user <name>", "User the Paperclip service runs as", process.env.USER ?? "paperclip")
    .option("--env-file <path>", "EnvironmentFile shared with the Paperclip service")
    .option("--output-dir <dir>", "Write the files here instead of printing them")
    .action((opts: RunnerUnitsOptions) => {
      const instanceId = resolvePaperclipInstanceId(opts.instance);
      const files = buildRunnerUnits({
        serviceName: opts.service ?? "paperclip",
        user: opts.user ?? "paperclip",
        envFile: opts.envFile,
        requestPath: resolveMaintenancePaths({ instanceId }).request,
        shimPath: resolveInstallStorePaths().shimPath,
        instanceId,
      });
      for (const [name, content] of Object.entries(files)) {
        if (opts.outputDir) {
          const target = path.join(opts.outputDir, name);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, { mode: 0o644 });
          console.log(`wrote ${target}`);
        } else {
          console.log(`# ---- ${name} ----\n${content}`);
        }
      }
    });
}
