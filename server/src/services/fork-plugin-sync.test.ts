import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findForkPluginBundleRoot,
  forkPluginDigest,
  needsForkPluginRelocation,
  recordForkPluginRelocations,
  syncForkPlugins,
} from "./fork-plugin-sync.js";

const roots: string[] = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-plugin-sync-"));
  roots.push(dir);
  return dir;
}
function writePlugin(dir: string, version: string, worker: string) {
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@paperclipai/plugin-jira", version }));
  fs.writeFileSync(path.join(dir, "dist", "worker.js"), worker);
  fs.writeFileSync(path.join(dir, "dist", "manifest.js"), `export default { version: "${version}" };`);
}
const logger = { info: vi.fn(), warn: vi.fn() };
const target = (packagePath: string | null, status = "ready") => ({
  id: "p1", pluginKey: "paperclip.jira", packageName: "@paperclipai/plugin-jira", packagePath, status,
});

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("fork plugin sync (#34)", () => {
  it("replaces an older local install with the payload's build and keeps the previous files", () => {
    const payload = tempDir();
    writePlugin(path.join(payload, "fork-plugins", "plugin-jira"), "0.2.0", "new worker");
    const installed = path.join(tempDir(), "paperclip-plugin-jira");
    writePlugin(installed, "0.1.0", "old worker");
    fs.writeFileSync(path.join(installed, "dist", "stale.js"), "stale");

    const results = syncForkPlugins({ bundleRoot: path.join(payload, "fork-plugins"), installed: [target(installed)], logger });

    expect(results).toEqual([expect.objectContaining({ outcome: "updated", fromVersion: "0.1.0", toVersion: "0.2.0" })]);
    expect(fs.readFileSync(path.join(installed, "dist", "worker.js"), "utf8")).toBe("new worker");
    expect(fs.existsSync(path.join(installed, "dist", "stale.js"))).toBe(false);
    expect(fs.readFileSync(path.join(`${installed}.previous`, "dist", "worker.js"), "utf8")).toBe("old worker");
    expect(forkPluginDigest(installed)).toBe(forkPluginDigest(path.join(payload, "fork-plugins", "plugin-jira")));
  });

  it("leaves an install that already matches the payload alone", () => {
    const payload = tempDir();
    writePlugin(path.join(payload, "fork-plugins", "plugin-jira"), "0.2.0", "same");
    const installed = path.join(tempDir(), "jira");
    writePlugin(installed, "0.2.0", "same");
    const results = syncForkPlugins({ bundleRoot: path.join(payload, "fork-plugins"), installed: [target(installed)], logger });
    expect(results).toEqual([expect.objectContaining({ outcome: "current" })]);
    expect(fs.existsSync(`${installed}.previous`)).toBe(false);
  });

  it("skips plugins that are not bundled, uninstalled, or have no local path, and reports a missing path", () => {
    const payload = tempDir();
    writePlugin(path.join(payload, "fork-plugins", "plugin-jira"), "0.2.0", "new");
    const results = syncForkPlugins({
      bundleRoot: path.join(payload, "fork-plugins"),
      installed: [
        { ...target("/x"), packageName: "@other/plugin" },
        target(path.join(payload, "gone"), "uninstalled"),
        target(null),
        target(path.join(payload, "missing")),
      ],
      logger,
    });
    expect(results).toEqual([expect.objectContaining({ outcome: "failed" })]);
  });

  it("does nothing when the payload ships no bundle", () => {
    expect(syncForkPlugins({ bundleRoot: null, installed: [target("/x")], logger })).toEqual([]);
  });

  it("finds the bundle by walking up from the server, or from the env override", () => {
    const payload = tempDir();
    fs.mkdirSync(path.join(payload, "fork-plugins"));
    const serverDir = path.join(payload, "node_modules", "@paperclipai", "server", "dist", "services");
    fs.mkdirSync(serverDir, { recursive: true });
    expect(findForkPluginBundleRoot({}, serverDir)).toBe(path.join(payload, "fork-plugins"));
    expect(findForkPluginBundleRoot({ PAPERCLIP_FORK_PLUGIN_BUNDLE_DIR: path.join(payload, "none") }, serverDir)).toBeNull();
  });
});

describe("fork plugin relocation out of payloads (#74)", () => {
  function payloads() {
    const home = tempDir();
    const installs = path.join(home, "cli", "installs", "git");
    const oldBundle = path.join(installs, "0188236f393c", "fork-plugins");
    const newBundle = path.join(installs, "f84c38e9aaaa", "fork-plugins");
    writePlugin(path.join(oldBundle, "plugin-jira"), "0.1.0", "old worker");
    writePlugin(path.join(newBundle, "plugin-jira"), "0.2.0", "new worker");
    const stableRoot = path.join(home, "instances", "default", "fork-plugins");
    return { oldBundle, newBundle, stableRoot };
  }

  it("moves a plugin whose old payload was pruned to the stable root and keeps its id", async () => {
    const { oldBundle, newBundle, stableRoot } = payloads();
    const oldPath = path.join(oldBundle, "plugin-jira");
    fs.rmSync(path.dirname(oldBundle), { recursive: true, force: true });

    const results = syncForkPlugins({ bundleRoot: newBundle, installed: [target(oldPath)], logger, stableRoot });

    const stablePath = path.join(stableRoot, "plugin-jira");
    expect(results).toEqual([expect.objectContaining({ pluginId: "p1", outcome: "relocated", packagePath: stablePath, toVersion: "0.2.0" })]);
    expect(fs.readFileSync(path.join(stablePath, "dist", "worker.js"), "utf8")).toBe("new worker");
    expect(forkPluginDigest(stablePath)).toBe(forkPluginDigest(path.join(newBundle, "plugin-jira")));
    const manifest = await import(pathToFileURL(path.join(stablePath, "dist", "manifest.js")).href);
    expect(manifest.default).toEqual({ version: "0.2.0" });

    const update = vi.fn(async () => ({}));
    await recordForkPluginRelocations(results, { update }, logger);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("p1", { packagePath: stablePath });

    // The next deploy prunes this payload too; the stable copy survives and just stays current.
    fs.rmSync(path.dirname(newBundle), { recursive: true, force: true });
    const next = payloads();
    const again = syncForkPlugins({ bundleRoot: next.newBundle, installed: [target(stablePath)], logger, stableRoot });
    expect(again).toEqual([expect.objectContaining({ outcome: "current" })]);
  });

  it("moves a plugin still installed inside a payload directory, including the current one", () => {
    const { oldBundle, newBundle, stableRoot } = payloads();
    for (const installed of [path.join(oldBundle, "plugin-jira"), path.join(newBundle, "plugin-jira")]) {
      const results = syncForkPlugins({ bundleRoot: newBundle, installed: [target(installed)], logger, stableRoot });
      expect(results).toEqual([expect.objectContaining({ outcome: "relocated", packagePath: path.join(stableRoot, "plugin-jira") })]);
    }
  });

  it("leaves installs outside payloads where they are", () => {
    const { newBundle, stableRoot } = payloads();
    const elsewhere = path.join(tempDir(), "paperclip-plugin-jira");
    writePlugin(elsewhere, "0.2.0", "new worker");
    expect(needsForkPluginRelocation(elsewhere, newBundle, stableRoot)).toBe(false);
    expect(needsForkPluginRelocation(path.join(stableRoot, "plugin-jira"), newBundle, stableRoot)).toBe(true);
    const results = syncForkPlugins({ bundleRoot: newBundle, installed: [target(elsewhere)], logger, stableRoot });
    expect(results).toEqual([expect.objectContaining({ outcome: "current" })]);
  });

  it("logs and keeps going when the registry update fails", async () => {
    const update = vi.fn(async () => { throw new Error("db down"); });
    await expect(recordForkPluginRelocations(
      [{ pluginId: "p1", pluginKey: "paperclip.jira", packageName: "@paperclipai/plugin-jira", outcome: "relocated", packagePath: "/x" }],
      { update },
      logger,
    )).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});
