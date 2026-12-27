import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolvePaperclipInstanceRootForAdapter } from "@paperclipai/adapter-utils/server-utils";
import { CLAUDE_TOOL_SHELL_SELECTION_LINES } from "./claude-config.js";

/**
 * Host command guard for local Claude runs.
 *
 * Local agent sessions share the orchestrator host. Dependency installs,
 * builds, typecheck, lint and test suites can exhaust its memory, so those
 * commands run in CI instead. The guard is a `CLAUDE_CODE_SHELL_PREFIX`
 * script: Claude Code runs `<prefix> "<full command string>"` for every Bash
 * tool call, in both the CLI lane and the ACP lane, so one env var covers both
 * without touching the operator's shared Claude settings.
 *
 * Remote and sandbox targets keep their own isolation and are not guarded.
 */

/** Reserved adapter env key the server sets from the instance setting. */
export const PAPERCLIP_HOST_COMMAND_GUARD_ENV = "PAPERCLIP_HOST_COMMAND_GUARD";
/** Env key that carries a shell prefix that was configured before the guard. */
export const PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV = "PAPERCLIP_HOST_GUARD_NEXT_PREFIX";

export const HOST_COMMAND_GUARD_ACTIVE_LOG =
  "[paperclip] Host command guard active: build, typecheck, lint, test and install commands are refused; validation runs in CI. " +
  "Long waits (sleep over 20s, gh run watch, gh pr checks --watch) are refused; schedule the issue monitor instead.\n";

export const HOST_COMMAND_GUARD_REFUSAL_MESSAGE =
  "[paperclip] Command refused on the orchestrator host: dependency installs, builds, typecheck, lint and test suites run in CI. " +
  "Push the branch and read the CI result instead.";

/**
 * Waiting inside a run (sleep, `gh run watch`, polling loops on CI, deploys or
 * registries) holds the host execution slot for minutes and ends in adapter
 * timeouts. The wait belongs to a persisted issue monitor: the run dispatches,
 * schedules the monitor and exits; Paperclip wakes the assignee later.
 */
export const HOST_WAIT_GUARD_REFUSAL_MESSAGE =
  "[paperclip] Long wait refused inside the run: do not sleep over 20s, watch or poll CI, deploys or registries. " +
  "Dispatch, schedule the issue monitor (PATCH /api/issues/{id} with executionPolicy.monitor.nextCheckAt a few minutes ahead), " +
  "end the run, and check once when woken with issue_monitor_due.";

// The blocked-command pattern is a POSIX ERE (for `grep -E` in the guard
// script) that also compiles unchanged as a JavaScript RegExp (with the `m`
// flag, so `^` matches at each line start like grep's per-line matching).
// To stay portable it uses only literal spaces (no `\s`, `\b`, POSIX classes,
// or non-capturing groups) and must never contain a single quote, because the
// script embeds it single-quoted.
//
// A command word only counts at a command boundary: the start of a line or
// after `;`, `&`, `|`, `(` (covers `$(`) or a backtick, followed by optional
// `VAR=value` assignments and wrappers (`sudo`, `env`, `timeout 600`, `npx`,
// `xargs`, ...), and an optional path (`./node_modules/.bin/`). So
// `git commit -m "fix build"`, `cat build.log` and `ls dist/build` pass, while
// `timeout 600 pnpm typecheck`, `cd x && pnpm -r build`, `npx tsc --noEmit`,
// `pnpm --filter foo test` and `vendor/bin/phpunit` are refused.
//
// Known limits (reasonable, not perfect):
// - A boundary character inside quotes still counts, so
//   `git commit -m "a; pnpm build"` is refused (false positive).
// - Commands nested in a quoted string (`bash -c "pnpm build"`), separated by
//   tabs or backslash-newline, or reached through other runners (`make test`,
//   `node node_modules/.bin/tsc`, aliases, scripts) are not detected.
// - `pnpm add` / `yarn add` are allowed on purpose; bare `yarn` installs and
//   is refused.
// - Harmless invocations such as `tsc --version` are refused too.
// - If `grep` is missing on the host the guard lets the command through.
const START = "(^|[;&|(`])[ ]*";
const PREFIX =
  "(([A-Za-z_][A-Za-z0-9_]*=[^ ;&|]*|(sudo|exec|time|nice|nohup|command|npx|bunx|xargs|env|timeout)([ ]+(-[^ ;&|]*|[0-9]+[smhd]?))*)[ ]+)*";
const PATH_PREFIX = "([^ ;&|()`]*/)?";
const END = "([ ;&|)`]|$)";
const SCRIPT_NAMES =
  "(build|typecheck|type-check|lint|test|t|tsc|vue-tsc|vitest|jest|eslint)([:-][^ ;&|)`]*)?";
const PACKAGE_MANAGER =
  "(npm|pnpm|yarn|bun)([ ]+-[^ ;&|]*([ ]+[^- ;&|][^ ;&|]*)?)*[ ]+" +
  "(install|i|ci|((run|run-script|exec|dlx|x)([ ]+-[^ ;&|]*)*[ ]+)?" + SCRIPT_NAMES + ")" + END;
// Bare `yarn` (optionally with flags only) is a full install.
const BARE_YARN = "yarn([ ]+-[^ ;&|]*)*[ ]*([;&|)`]|$)";
const COMPOSER = "composer([ ]+-[^ ;&|]*)*[ ]+install" + END;
const TURBO =
  "turbo([ ]+-[^ ;&|]*)*[ ]+(run[ ]+)?(build|typecheck|type-check|lint|test)([:-][^ ;&|)`]*)?" + END;
const DIRECT_TOOLS = "(tsc|vue-tsc|vitest|jest|phpunit|eslint)" + END;

export const HOST_COMMAND_GUARD_PATTERN =
  START + PREFIX + PATH_PREFIX + "(" + [PACKAGE_MANAGER, BARE_YARN, COMPOSER, TURBO, DIRECT_TOOLS].join("|") + ")";

const BLOCKED_HOST_COMMAND_REGEX = new RegExp(HOST_COMMAND_GUARD_PATTERN, "m");

/** True when the guard script would refuse this Bash tool command. */
export function matchesBlockedHostCommand(command: string): boolean {
  return BLOCKED_HOST_COMMAND_REGEX.test(command);
}

// Long waits. Same portability rules as above. A loop body (`do sleep 30`,
// `then sleep 30`) also counts as a command boundary. Refused: `sleep` over
// 20 seconds (or with an m/h/d unit), `gh run watch`, `gh pr checks --watch`.
// Short pauses (`sleep 5` after a merge) stay allowed. Known limits: waits
// behind variables (`$G run watch`) or other runners are not detected.
const WAIT_START = "(^|[;&|(`]|do |then |else )[ ]*";
const SLEEP_SECONDS = "0*(2[1-9]|[3-9][0-9]|[1-9][0-9][0-9]+)([.][0-9]+)?s?";
const SLEEP_UNIT = "[0-9]*[.]?[0-9]+[mhd]";
const LONG_SLEEP = "sleep[ ]+(" + SLEEP_SECONDS + "|" + SLEEP_UNIT + ")" + END;
const GH_RUN_WATCH = "gh([ ]+-[^ ;&|]*)*[ ]+run[ ]+watch" + END;
const GH_CHECKS_WATCH = "gh([ ]+-[^ ;&|]*)*[ ]+pr[ ]+checks[^;&|]*[ ]--watch" + END;

export const HOST_WAIT_GUARD_PATTERN =
  WAIT_START + PREFIX + PATH_PREFIX + "(" + [LONG_SLEEP, GH_RUN_WATCH, GH_CHECKS_WATCH].join("|") + ")";

const BLOCKED_WAIT_REGEX = new RegExp(HOST_WAIT_GUARD_PATTERN, "m");

/** True when the guard script would refuse this command as a long wait. */
export function matchesBlockedWaitCommand(command: string): boolean {
  return BLOCKED_WAIT_REGEX.test(command);
}

function singleQuoteSafe(value: string, label: string): string {
  if (value.includes("'")) throw new Error(`Host command guard ${label} must not contain a single quote.`);
  return value;
}

/** Shell prefix script that refuses blocked commands and runs the rest. */
export function buildHostCommandGuardScript(): string {
  const pattern = singleQuoteSafe(HOST_COMMAND_GUARD_PATTERN, "pattern");
  const message = singleQuoteSafe(HOST_COMMAND_GUARD_REFUSAL_MESSAGE, "message");
  const waitPattern = singleQuoteSafe(HOST_WAIT_GUARD_PATTERN, "wait pattern");
  const waitMessage = singleQuoteSafe(HOST_WAIT_GUARD_REFUSAL_MESSAGE, "wait message");
  return [
    "#!/bin/sh",
    "# Paperclip host command guard: installs, builds, typecheck, lint and test",
    "# suites run in CI, not on the orchestrator host. Long waits belong to an",
    "# issue monitor, not to the run.",
    `if printf '%s' "$1" | grep -Eq -- '${pattern}'; then`,
    `  printf '%s\\n' '${message}' >&2`,
    "  exit 126",
    "fi",
    `if printf '%s' "$1" | grep -Eq -- '${waitPattern}'; then`,
    `  printf '%s\\n' '${waitMessage}' >&2`,
    "  exit 126",
    "fi",
    // Chain to a prefix that was configured before the guard took the slot.
    `next=\${${PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV}:-}`,
    'if [ -n "$next" ] && [ -x "$next" ]; then',
    '  exec "$next" "$1"',
    "fi",
    ...CLAUDE_TOOL_SHELL_SELECTION_LINES,
    'exec "${shell:-/bin/sh}" -c "$1"',
    "",
  ].join("\n");
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Directory under the instance root that holds the guard script. */
export function resolveHostCommandGuardDir(env: NodeJS.ProcessEnv): string {
  const instanceRoot = resolvePaperclipInstanceRootForAdapter({
    homeDir: nonEmpty(env.PAPERCLIP_HOME) ?? undefined,
    instanceId: nonEmpty(env.PAPERCLIP_INSTANCE_ID) ?? undefined,
    env,
  });
  return path.resolve(instanceRoot, "runtime", "claude-host-guard");
}

/**
 * Write the guard script under a content-hash name (atomic, idempotent) and
 * return its path. A changed script gets a new name, so a running session
 * never sees a half-written file.
 */
export async function installHostCommandGuard(input: { dir: string }): Promise<string> {
  const script = buildHostCommandGuardScript();
  const hash = createHash("sha256").update(script).digest("hex").slice(0, 16);
  const target = path.join(input.dir, `host-command-guard-${hash}.sh`);
  await fs.mkdir(input.dir, { recursive: true, mode: 0o700 });
  const existing = await fs.readFile(target, "utf8").catch(() => null);
  if (existing === script) {
    await fs.chmod(target, 0o700);
    return target;
  }
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, script, { mode: 0o700 });
    await fs.chmod(tmp, 0o700);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return target;
}

/**
 * Point `CLAUDE_CODE_SHELL_PREFIX` at the guard. A different prefix that was
 * already configured (run env first, then the inherited process env) moves to
 * `PAPERCLIP_HOST_GUARD_NEXT_PREFIX` so the guard chains to it.
 */
export function applyHostCommandGuard(
  env: Record<string, unknown>,
  guardPath: string,
  inheritedEnv: NodeJS.ProcessEnv = {},
): void {
  const fromEnv = typeof env.CLAUDE_CODE_SHELL_PREFIX === "string" ? nonEmpty(env.CLAUDE_CODE_SHELL_PREFIX) : null;
  const existing = fromEnv ?? nonEmpty(inheritedEnv.CLAUDE_CODE_SHELL_PREFIX);
  // Always set the chain key explicitly so a stale inherited value cannot leak in.
  env[PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV] = existing && existing !== guardPath ? existing : "";
  env.CLAUDE_CODE_SHELL_PREFIX = guardPath;
}

/**
 * The server sets the reserved env key from the instance setting. Anything
 * other than an explicit off value keeps the guard on (fail closed).
 */
export function isHostCommandGuardEnabled(env: Record<string, unknown>): boolean {
  const raw = env[PAPERCLIP_HOST_COMMAND_GUARD_ENV];
  if (typeof raw !== "string") return true;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

/**
 * Install and apply the guard for a local run when enabled. Returns the guard
 * path, or null when disabled or when installation failed (logged; the run
 * continues unguarded rather than failing).
 */
export async function prepareLocalHostCommandGuard(input: {
  env: Record<string, unknown>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
}): Promise<string | null> {
  if (!isHostCommandGuardEnabled(input.env)) return null;
  const hostEnv = input.hostEnv ?? process.env;
  try {
    const guardPath = await installHostCommandGuard({ dir: resolveHostCommandGuardDir(hostEnv) });
    applyHostCommandGuard(input.env, guardPath, hostEnv);
    await input.onLog("stdout", HOST_COMMAND_GUARD_ACTIVE_LOG);
    return guardPath;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await input.onLog("stderr", `[paperclip] Warning: could not install the host command guard: ${reason}\n`);
    return null;
  }
}
