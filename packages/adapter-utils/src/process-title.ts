import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type NamedProviderCommand = { command: string; args: string[] };

/** `ppc-<cli>`; an ACP bridge `<cli>-agent-acp` is `ppc-<cli>-acp`, within the 15-character process name. */
export function providerProcessTitle(command: string): string {
  const name = path.basename(command).replace(/\.(exe|cmd|js|cjs|mjs)$/i, "").replace(/-agent-acp$/, "-acp");
  return `ppc-${name}`;
}

// A relative path with a slash would resolve against the server's working
// directory rather than the agent's, so it is left alone.
function resolveExecutable(command: string, searchPath: string | undefined): string | null {
  if (command.includes("/") && !path.isAbsolute(command)) return null;
  const candidates = command.includes("/")
    ? [command]
    : (searchPath ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

function readHead(file: string): Buffer {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(256);
    const bytes = fs.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

function isElf(head: Buffer): boolean {
  return head.length >= 4 && head[0] === 0x7f && head.subarray(1, 4).toString("latin1") === "ELF";
}

function nodeShebang(head: Buffer): string[] | null {
  const firstLine = head.toString("utf8").split("\n")[0] ?? "";
  if (!firstLine.startsWith("#!")) return null;
  let tokens = firstLine.slice(2).trim().split(/\s+/);
  if (path.basename(tokens[0] ?? "") === "env") tokens = tokens.slice(tokens[1] === "-S" ? 2 : 1);
  return path.basename(tokens[0] ?? "") === "node" ? tokens : null;
}

// The link directory has a predictable name under the shared temp directory, so
// another user could create it first and plant links there. Use it only when it
// is a real directory owned by this user with no group or other access.
function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing to use ${dir} for process names: it is not a private directory of this user.`);
  }
}

function linkUnderTitle(executable: string, title: string): string {
  const root = path.join(os.tmpdir(), `paperclip-process-names-${process.getuid?.() ?? "user"}`);
  const dir = path.join(root, createHash("sha256").update(executable).digest("hex").slice(0, 16));
  ensurePrivateDir(root);
  ensurePrivateDir(dir);
  const link = path.join(dir, title);
  try {
    if (fs.readlinkSync(link) === executable) return link;
  } catch {
    // Missing or not a link; create it below.
  }
  const temporary = `${link}.${process.pid}.tmp`;
  fs.rmSync(temporary, { force: true });
  fs.symlinkSync(executable, temporary);
  fs.renameSync(temporary, link);
  return link;
}

/**
 * Path of a native provider executable under its `ppc-<cli>` name, for
 * settings that hold a path another process executes (for example the CLI an
 * ACP bridge starts). Only native (ELF) binaries get a link: a link does not
 * rename a Node process, and shell wrappers may locate files from $0.
 */
export function namedLocalProviderExecutable(
  command: string,
  env: Record<string, string | undefined> | undefined,
): string {
  if (process.platform !== "linux") return command;
  try {
    const executable = resolveExecutable(command, env?.PATH ?? process.env.PATH);
    if (!executable || !isElf(readHead(executable))) return command;
    return linkUnderTitle(executable, providerProcessTitle(command));
  } catch {
    return command;
  }
}

/**
 * Shell form of a local ACP agent command, renamed like
 * `nameLocalProviderCommand`. Only plain commands (an executable and simple
 * arguments, no quoting or shell syntax) are renamed; anything else is
 * returned unchanged.
 */
export function nameLocalProviderShellCommand(
  commandLine: string,
  env: Record<string, string | undefined> | undefined,
): string {
  const parts = commandLine.trim().split(/\s+/);
  if (!parts[0] || parts.some((part) => !/^[\w./@:=+,-]+$/.test(part))) return commandLine;
  const named = nameLocalProviderCommand(parts[0], parts.slice(1), env);
  if (named.command === parts[0]) return commandLine;
  return [named.command, ...named.args].map((part) => JSON.stringify(part)).join(" ");
}

/**
 * Run a local provider CLI as `ppc-<cli>` in `top` and `ps`. The kernel names a
 * native process after the file it executes, so a native CLI runs through a
 * link with that name. Node renames its main thread during bootstrap, so a Node
 * CLI gets the title from a preload passed to its interpreter only, never
 * through NODE_OPTIONS, which would reach every Node process the agent starts.
 * Shell wrappers and other scripts keep their original path (they may locate
 * files from $0), as does anything unexpected.
 */
export function nameLocalProviderCommand(
  command: string,
  args: string[],
  env: Record<string, string | undefined> | undefined,
): NamedProviderCommand {
  if (process.platform !== "linux") return { command, args };
  try {
    const searchPath = env?.PATH ?? process.env.PATH;
    const executable = resolveExecutable(command, searchPath);
    if (!executable) return { command, args };
    const title = providerProcessTitle(command);
    const head = readHead(executable);
    if (isElf(head)) return { command: linkUnderTitle(executable, title), args };
    const shebang = nodeShebang(head);
    if (!shebang) return { command, args };
    const [interpreter, ...interpreterArgs] = shebang;
    const node = resolveExecutable(interpreter!, searchPath);
    if (!node) return { command, args };
    const preload = `data:text/javascript,${encodeURIComponent(`process.title=${JSON.stringify(title)}`)}`;
    return { command: node, args: [...interpreterArgs, "--import", preload, executable, ...args] };
  } catch {
    return { command, args };
  }
}
