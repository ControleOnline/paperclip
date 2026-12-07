import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findForkPluginBundleRoot, forkPluginDigest, syncForkPlugins } from "./fork-plugin-sync.js";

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
