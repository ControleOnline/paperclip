import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_AUTO_UPDATE_SETTINGS, type AutoUpdateSettings } from "@paperclipai/shared";
import {
  readAutoUpdateChecks,
  readAutoUpdateRequest,
  readServerActivity,
  resolveMaintenancePaths,
} from "@paperclipai/shared/auto-update-files";
import { createAutoUpdateService } from "../services/auto-update.js";

const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);

function response(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe("auto-update service", () => {
  let root: string;
  let settings: AutoUpdateSettings;
  let activeRuns: number;
  let releasePublished: boolean;
  let headSha: string;
  let current: Date;
  let calls: string[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-auto-update-"));
    fs.mkdirSync(path.join(root, "home", "cli"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "home", "cli", "install.json"),
      JSON.stringify({ source: "git", version: "0.3.1", repo: "ControleOnline/paperclip", ref: "controleonline", sha: OLD_SHA, previous: [] }),
    );
    settings = { ...DEFAULT_AUTO_UPDATE_SETTINGS, enabled: true, time: "04:00" };
    activeRuns = 0;
    releasePublished = true;
    headSha = NEW_SHA;
    current = new Date(2026, 11, 6, 4, 30);
    calls = [];
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function service() {
    const paths = resolveMaintenancePaths({ instanceRoot: path.join(root, "instance") });
    const svc = createAutoUpdateService({
      paths,
      paperclipHome: path.join(root, "home"),
      getSettings: async () => settings,
      countActiveRuns: async () => activeRuns,
      backups: { enabled: true, intervalMinutes: 60 },
      now: () => current,
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.includes("/commits/")) return response(200, { sha: headSha });
        if (url.includes("/releases/tags/")) {
          return releasePublished
            ? response(200, { assets: [{ name: "paperclip-payload-x.tar.gz" }, { name: "paperclip-payload-x.tar.gz.sha256" }] })
            : response(404, {});
        }
        return response(500, {});
      },
    });
    return { svc, paths };
  }

  it("writes a request when the head moved, the payload is published and the instance is idle", async () => {
    const { svc, paths } = service();
    const check = await svc.tick();
    expect(check?.outcome).toBe("requested");
    expect(readAutoUpdateRequest(paths)).toMatchObject({ targetSha: NEW_SHA, repo: "ControleOnline/paperclip", branch: "controleonline", trigger: "scheduled" });
    expect(readServerActivity(paths)?.activeRunCount).toBe(0);
    expect(calls[0]).toContain("/repos/ControleOnline/paperclip/commits/controleonline");
    expect(calls[1]).toContain("/releases/tags/payload-bbbbbbbbbbbb");
  });

  it("does nothing before the configured time or when disabled", async () => {
    current = new Date(2026, 11, 6, 3, 59);
    expect(await service().svc.tick()).toBeNull();
    current = new Date(2026, 11, 6, 5, 0);
    settings = { ...settings, enabled: false };
    expect(await service().svc.tick()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("waits for idle instead of requesting while runs are active", async () => {
    activeRuns = 2;
    const { svc, paths } = service();
    expect((await svc.tick())?.outcome).toBe("waiting_for_idle");
    expect(readAutoUpdateRequest(paths)).toBeNull();
    activeRuns = 0;
    expect((await svc.tick())?.outcome).toBe("requested");
  });

  it("requires the published payload release", async () => {
    releasePublished = false;
    const { svc, paths } = service();
    expect((await svc.tick())?.outcome).toBe("release_missing");
    expect(readAutoUpdateRequest(paths)).toBeNull();
  });

  it("checks only once per day after an up-to-date result", async () => {
    headSha = OLD_SHA;
    const { svc, paths } = service();
    expect((await svc.tick())?.outcome).toBe("up_to_date");
    current = new Date(2026, 11, 6, 6, 0);
    expect(await svc.tick()).toBeNull();
    expect(readAutoUpdateChecks(paths)).toHaveLength(1);
    const status = await svc.getStatus();
    expect(new Date(status.autoUpdate.nextCheckAt!).getDate()).toBe(7);
  });

  it("refuses the upstream repository", async () => {
    settings = { ...settings, repo: "paperclipai/paperclip" };
    const { svc } = service();
    const check = await svc.check("manual");
    expect(check.outcome).toBe("error");
    expect(calls).toEqual([]);
  });

  it("reports a stale runner when a request is not picked up", async () => {
    const { svc } = service();
    await svc.check("manual");
    current = new Date(current.getTime() + 11 * 60 * 1000);
    const status = await svc.getStatus();
    expect(status.autoUpdate.pendingRequest?.targetSha).toBe(NEW_SHA);
    expect(status.autoUpdate.runnerStale).toBe(true);
    expect(status.autoUpdate.installed?.sha).toBe(OLD_SHA);
  });
});
