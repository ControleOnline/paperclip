import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { runGitHubCurl, type CommandRunner } from "./command-runner.js";
import { smokePayload } from "./smoke.js";

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * ControleOnline fork: a fork's CI publishes each commit's built payload as the
 * release `payload-<sha12>` with a sha256 file. Installing it avoids building
 * on a small host. Returns the payload version, or null when no verified
 * prebuilt payload exists (the caller then builds from source). Set
 * PAPERCLIP_GIT_PREBUILT_PAYLOAD=0 to always build.
 */
export async function installPublishedGitPayload(
  repo: string,
  identifier: string,
  payloadPath: string,
  stagingRoot: string,
  runCommand: CommandRunner,
): Promise<string | null> {
  if (process.env.PAPERCLIP_GIT_PREBUILT_PAYLOAD === "0") return null;
  const asset = `paperclip-payload-${identifier}.tar.gz`;
  const base = `https://github.com/${repo}/releases/download/payload-${identifier}`;
  const prebuiltRoot = path.join(stagingRoot, "prebuilt");
  const archivePath = path.join(stagingRoot, asset);
  fs.mkdirSync(prebuiltRoot, { recursive: true, mode: 0o700 });
  try {
    try {
      await runGitHubCurl(["--fail", "--silent", "--show-error", "--location", "--output", `${archivePath}.sha256`, `${base}/${asset}.sha256`], runCommand, { maxBuffer: 1024 * 1024 });
    } catch {
      return null; // Not published for this commit.
    }
    const expected = fs.readFileSync(`${archivePath}.sha256`, "utf8").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`Published payload checksum for ${identifier} is malformed.`);
    await runGitHubCurl(["--fail", "--silent", "--show-error", "--location", "--output", archivePath, `${base}/${asset}`], runCommand, { maxBuffer: 4 * 1024 * 1024 });
    const actual = await sha256File(archivePath);
    if (actual !== expected) throw new Error(`Published payload ${identifier} failed its sha256 check.`);
    await runCommand("tar", ["-xzf", archivePath, "-C", prebuiltRoot], { maxBuffer: 4 * 1024 * 1024 });
    fs.rmSync(archivePath, { force: true });
    const extracted = path.join(prebuiltRoot, identifier);
    const metadataPath = path.join(extracted, "node_modules", "paperclipai", "package.json");
    if (!fs.existsSync(metadataPath)) throw new Error(`Published payload ${identifier} does not contain the paperclipai CLI.`);
    const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as { version: string };
    await smokePayload(extracted, metadata.version, runCommand);
    fs.renameSync(extracted, payloadPath);
    return metadata.version;
  } finally {
    fs.rmSync(prebuiltRoot, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
    fs.rmSync(`${archivePath}.sha256`, { force: true });
  }
}
