import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readAutoUpdateRuns,
  resolveMaintenancePaths,
  writeJsonFileAtomic,
  type MaintenancePaths,
} from "@paperclipai/shared/auto-update-files";
import { buildRunnerUnits, runAutoUpdate } from "../commands/auto-update.js";

let root: string;
let paths: MaintenancePaths;
let previousPaperclipHome: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-auto-update-run-"));
  previousPaperclipHome = process.env.PAPERCLIP_HOME;
  process.env.PAPERCLIP_HOME = path.join(root, "paperclip");
  paths = resolveMaintenancePaths({ instanceRoot: path.join(root, "instance") });
  writeJsonFileAtomic(paths.request, {
    id: "req-1",
    requestedAt: new Date().toISOString(),
    trigger: "scheduled",
    repo: "ControleOnline/paperclip",
    branch: "controleonline",
    targetSha: "b".repeat(40),
  });
});

afterEach(() => {
  if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousPaperclipHome;
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = undefined;
});

function idle(activeRunCount = 0) {
  writeJsonFileAtomic(paths.serverActivity, { updatedAt: new Date().toISOString(), pid: 1, activeRunCount });
}

describe("auto-update runner", () => {
  it("does nothing without a pending request", async () => {
    fs.rmSync(paths.request);
    const update = vi.fn();
    expect(await runAutoUpdate({}, { paths, update })).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it("consumes the request, restarts when idle, validates health and records success", async () => {
    idle();
    const runRestartCommand = vi.fn(async () => undefined);
    const waitForHealth = vi.fn(async () => undefined);
    const update = vi.fn(async (options, overrides) => {
      expect(options).toMatchObject({ yes: true, repo: "ControleOnline/paperclip", ref: "controleonline" });
      const restarted = await overrides!.restartActiveService!("0.3.2");
      return { changed: true, restarted };
    });
    const record = await runAutoUpdate(
      { restartCommand: "sudo -n systemctl restart paperclip" },
      { paths, update, runRestartCommand, waitForHealth, restartManagedServiceIfActive: async () => false },
    );
    expect(fs.existsSync(paths.request)).toBe(false);
    expect(runRestartCommand).toHaveBeenCalledWith("sudo -n systemctl restart paperclip");
    expect(waitForHealth).toHaveBeenCalledWith("0.3.2", 120_000);
    expect(record).toMatchObject({ status: "succeeded", restarted: true, requestId: "req-1", phase: "done" });
    expect(readAutoUpdateRuns(paths)).toHaveLength(1);
  });

  it("skips the restart and rolls back the link when runs stay active", async () => {
    idle(3);
    const runRestartCommand = vi.fn(async () => undefined);
    let clock = Date.now();
    const update = vi.fn(async (_options, overrides) => {
      try {
        await overrides!.restartActiveService!("0.3.2");
      } catch (error) {
        // update.ts rolls back and restarts the rolled-back version.
        const restarted = await overrides!.restartActiveService!("0.3.1");
        expect(restarted).toBe(false);
        throw new Error(`Updated git payload failed service validation and was rolled back to 0.3.1.`, { cause: error });
      }
      return { changed: true, restarted: true };
    });
    const record = await runAutoUpdate(
      { restartCommand: "restart", drainTimeoutMinutes: 1 },
      {
        paths, update, runRestartCommand,
        restartManagedServiceIfActive: async () => false,
        now: () => new Date(clock),
        sleep: async (ms) => { clock += ms; idle(3); },
      },
    );
    expect(runRestartCommand).not.toHaveBeenCalled();
    expect(record?.status).toBe("skipped");
  });

  it("records a rollback when health validation fails", async () => {
    idle();
    const update = vi.fn(async (_options, overrides) => {
      try {
        await overrides!.restartActiveService!("0.3.2");
      } catch (error) {
        await overrides!.restartActiveService!("0.3.1");
        throw new Error("Updated git payload failed service validation and was rolled back to 0.3.1.", { cause: error });
      }
      return { changed: true, restarted: true };
    });
    const runRestartCommand = vi.fn(async () => undefined);
    const waitForHealth = vi.fn(async (version: string) => {
      if (version === "0.3.2") throw new Error("unhealthy");
    });
    const record = await runAutoUpdate(
      { restartCommand: "restart" },
      { paths, update, runRestartCommand, waitForHealth, restartManagedServiceIfActive: async () => false },
    );
    expect(runRestartCommand).toHaveBeenCalledTimes(2);
    expect(waitForHealth).toHaveBeenLastCalledWith("0.3.1", 120_000);
    expect(record?.status).toBe("rolled_back");
  });

  it("builds minimal systemd units and a restart-only sudoers rule", () => {
    const files = buildRunnerUnits({
      serviceName: "paperclip",
      user: "paperclip",
      requestPath: "/home/paperclip/.paperclip/instances/default/maintenance/auto-update-request.json",
      shimPath: "/home/paperclip/.local/bin/paperclipai",
      envFile: "/etc/paperclip/env",
      instanceId: "default",
    });
    expect(files["paperclip-auto-update.path"]).toContain("PathExists=/home/paperclip/.paperclip/instances/default/maintenance/auto-update-request.json");
    expect(files["paperclip-auto-update.service"]).toContain("User=paperclip");
    expect(files["paperclip-auto-update.service"]).toContain("Environment=TMPDIR=/var/tmp");
    expect(files["paperclip-auto-update.service"]).toContain('auto-update run --restart-command "sudo -n /usr/bin/systemctl restart paperclip"');
    expect(files["sudoers.d/paperclip-auto-update"]).toContain("paperclip ALL=(root) NOPASSWD: /usr/bin/systemctl restart paperclip");
  });
});
