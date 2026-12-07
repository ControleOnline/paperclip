import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * ControleOnline fork (#34): the fork's own plugins (Jira, GitHub Issues) are
 * installed from a local path, so a payload update used to leave them on the
 * old build. The payload now ships them, built from the same commit, under
 * `<payload>/fork-plugins/<name>/{package.json,dist}`. At startup, before the
 * plugins load, every installed plugin whose package is in that bundle gets
 * the bundled files when they differ. Its configuration stays in the database
 * untouched; the loader then re-reads the manifest from disk.
 */

export const FORK_PLUGIN_BUNDLE_DIR = "fork-plugins";
export const FORK_PLUGIN_BUNDLE_DIR_ENV = "PAPERCLIP_FORK_PLUGIN_BUNDLE_DIR";
const MAX_PARENT_LEVELS = 8;

export interface ForkPluginBundle {
  packageName: string;
  version: string;
  root: string;
  digest: string;
}

export interface ForkPluginSyncTarget {
  id: string;
  pluginKey: string;
  packageName: string;
  packagePath: string | null;
  status: string;
}

export interface ForkPluginSyncResult {
  pluginKey: string;
  packageName: string;
  outcome: "updated" | "current" | "failed";
  fromVersion?: string | null;
  toVersion?: string;
  error?: string;
}

interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

/** The bundle directory of the running payload, or null when it ships none. */
export function findForkPluginBundleRoot(
  env: NodeJS.ProcessEnv = process.env,
  startDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  const override = env[FORK_PLUGIN_BUNDLE_DIR_ENV]?.trim();
  if (override) return fs.existsSync(override) ? override : null;
  let dir = startDir;
  for (let level = 0; level <= MAX_PARENT_LEVELS; level += 1) {
    const candidate = path.join(dir, FORK_PLUGIN_BUNDLE_DIR);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function listFiles(root: string, relative = ""): string[] {
  const dir = path.join(root, relative);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) return listFiles(root, rel);
    return entry.isFile() ? [rel] : [];
  }).sort();
}

/** Digest of what the sync replaces: package.json and every file under dist/. */
export function forkPluginDigest(root: string): string | null {
  if (!fs.existsSync(path.join(root, "package.json"))) return null;
  const hash = createHash("sha256");
  for (const rel of ["package.json", ...listFiles(root, "dist")]) {
    hash.update(rel).update("\0").update(fs.readFileSync(path.join(root, rel))).update("\0");
  }
  return hash.digest("hex");
}

function readPackage(root: string): { name?: unknown; version?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

export function readForkPluginBundles(bundleRoot: string): ForkPluginBundle[] {
  return fs.readdirSync(bundleRoot, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    const root = path.join(bundleRoot, entry.name);
    const pkg = readPackage(root);
    const digest = forkPluginDigest(root);
    if (!pkg || typeof pkg.name !== "string" || !digest || !fs.existsSync(path.join(root, "dist"))) return [];
    return [{ packageName: pkg.name, version: typeof pkg.version === "string" ? pkg.version : "0.0.0", root, digest }];
  });
}

/** Replaces package.json and dist/ of the installed copy; keeps the previous files next to it. */
function replaceInstalledFiles(bundle: ForkPluginBundle, packagePath: string) {
  const previous = `${packagePath}.previous`;
  fs.rmSync(previous, { recursive: true, force: true });
  fs.mkdirSync(previous, { recursive: true });
  if (fs.existsSync(path.join(packagePath, "dist"))) {
    fs.cpSync(path.join(packagePath, "dist"), path.join(previous, "dist"), { recursive: true });
  }
  if (fs.existsSync(path.join(packagePath, "package.json"))) {
    fs.copyFileSync(path.join(packagePath, "package.json"), path.join(previous, "package.json"));
  }
  const staged = `${packagePath}.next-dist`;
  fs.rmSync(staged, { recursive: true, force: true });
  fs.cpSync(path.join(bundle.root, "dist"), staged, { recursive: true });
  fs.rmSync(path.join(packagePath, "dist"), { recursive: true, force: true });
  fs.renameSync(staged, path.join(packagePath, "dist"));
  fs.copyFileSync(path.join(bundle.root, "package.json"), path.join(packagePath, "package.json"));
  const readme = path.join(bundle.root, "README.md");
  if (fs.existsSync(readme)) fs.copyFileSync(readme, path.join(packagePath, "README.md"));
}

/**
 * Brings every installed local-path copy of a bundled fork plugin to the
 * payload's build. Never throws: a failure leaves that plugin as it was.
 */
export function syncForkPlugins(input: {
  bundleRoot: string | null;
  installed: readonly ForkPluginSyncTarget[];
  logger: Logger;
}): ForkPluginSyncResult[] {
  if (!input.bundleRoot) return [];
  let bundles: ForkPluginBundle[];
  try {
    bundles = readForkPluginBundles(input.bundleRoot);
  } catch (err) {
    input.logger.warn({ err, bundleRoot: input.bundleRoot }, "fork plugin bundle unreadable; plugins keep their installed build");
    return [];
  }
  const byName = new Map(bundles.map((bundle) => [bundle.packageName, bundle]));
  const results: ForkPluginSyncResult[] = [];
  for (const plugin of input.installed) {
    const bundle = byName.get(plugin.packageName);
    if (!bundle || !plugin.packagePath || plugin.status === "uninstalled") continue;
    const base = { pluginKey: plugin.pluginKey, packageName: plugin.packageName };
    try {
      if (!fs.existsSync(plugin.packagePath)) throw new Error(`installed path ${plugin.packagePath} is missing`);
      if (path.resolve(plugin.packagePath).startsWith(path.resolve(input.bundleRoot))) {
        results.push({ ...base, outcome: "current", toVersion: bundle.version });
        continue;
      }
      if (forkPluginDigest(plugin.packagePath) === bundle.digest) {
        results.push({ ...base, outcome: "current", toVersion: bundle.version });
        continue;
      }
      const fromVersion = readPackage(plugin.packagePath)?.version;
      replaceInstalledFiles(bundle, plugin.packagePath);
      const result: ForkPluginSyncResult = {
        ...base,
        outcome: "updated",
        fromVersion: typeof fromVersion === "string" ? fromVersion : null,
        toVersion: bundle.version,
      };
      input.logger.info(result, "fork plugin updated to the payload's build");
      results.push(result);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      input.logger.warn({ ...base, err }, "fork plugin update failed; it keeps its installed build");
      results.push({ ...base, outcome: "failed", error });
    }
  }
  return results;
}
