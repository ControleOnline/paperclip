import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  HOST_COMMAND_GUARD_REFUSAL_MESSAGE,
  HOST_WAIT_GUARD_REFUSAL_MESSAGE,
  PAPERCLIP_HOST_COMMAND_GUARD_ENV,
  PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV,
  applyHostCommandGuard,
  buildHostCommandGuardScript,
  installHostCommandGuard,
  isHostCommandGuardEnabled,
  matchesBlockedHostCommand,
  matchesBlockedWaitCommand,
  prepareLocalHostCommandGuard,
} from "./host-command-guard.js";

const execFileAsync = promisify(execFile);

const BLOCKED = [
  "timeout 600 pnpm typecheck",
  "cd server && pnpm -r build",
  "npx tsc --noEmit",
  "pnpm --filter @paperclipai/server test",
  "vendor/bin/phpunit",
  "npm install",
  "npm ci",
  "pnpm i",
  "yarn",
  "yarn install",
  "composer install",
  "pnpm vitest run",
  "npx vitest",
  "jest --watch=false",
  "pnpm run lint",
  "npm run build:prod",
  "turbo run build",
  "CI=1 pnpm test",
  "(pnpm build)",
  "echo ready; tsc",
  "./node_modules/.bin/vitest",
  "bun test",
  "npm test -- foo",
  "sudo -E npm install",
  "echo ok\nnpm ci",
];

const ALLOWED = [
  'git commit -m "fix build"',
  "cat build.log",
  "ls dist/build",
  "pnpm add lodash",
  "git status",
  "grep -rn tsc src",
  "echo test",
  "node script.js",
  "gh run view 123",
  "pnpm --version",
  "composer require vendor/pkg",
  "npm view vitest version",
  "git log --grep test",
];

describe("matchesBlockedHostCommand", () => {
  it.each(BLOCKED)("refuses %j", (command) => {
    expect(matchesBlockedHostCommand(command)).toBe(true);
  });

  it.each(ALLOWED)("allows %j", (command) => {
    expect(matchesBlockedHostCommand(command)).toBe(false);
  });
});

const BLOCKED_WAITS = [
  "sleep 60",
  "sleep 30s",
  "sleep 1m",
  "sleep 0.5h",
  "unset GH_TOKEN GITHUB_TOKEN; sleep 60; gh pr checks 574 -R o/r",
  "for i in $(seq 1 18); do s=$(gh run view 1 -R o/r --json status); sleep 30; done",
  "for i in 1 2 3; do sleep 45; done",
  "if true; then sleep 90; fi",
  "gh run watch 52115308645 -R ControleOnline/api-community --exit-status --interval 30",
  "timeout 900 gh run watch 1",
  "cd x && gh pr checks 12 -R o/r --watch --interval 20",
];

const ALLOWED_WAITS = [
  "sleep 5",
  "sleep 20",
  "gh pr merge 1058 -R o/r --merge && sleep 5 && gh api repos/o/r",
  "gh run view 52115308645 -R o/r --json status,conclusion",
  "gh pr checks 574 -R o/r",
  'git commit -m "sleep 60 removed"',
  "grep -rn watch src",
  "gh run list -R o/r --limit 3",
];

describe("matchesBlockedWaitCommand", () => {
  it.each(BLOCKED_WAITS)("refuses %j", (command) => {
    expect(matchesBlockedWaitCommand(command)).toBe(true);
  });

  it.each(ALLOWED_WAITS)("allows %j", (command) => {
    expect(matchesBlockedWaitCommand(command)).toBe(false);
  });
});

describe("isHostCommandGuardEnabled", () => {
  it("is on unless explicitly turned off", () => {
    expect(isHostCommandGuardEnabled({})).toBe(true);
    expect(isHostCommandGuardEnabled({ [PAPERCLIP_HOST_COMMAND_GUARD_ENV]: "on" })).toBe(true);
    expect(isHostCommandGuardEnabled({ [PAPERCLIP_HOST_COMMAND_GUARD_ENV]: "garbage" })).toBe(true);
    for (const off of ["off", "0", "false", "NO", " Off "]) {
      expect(isHostCommandGuardEnabled({ [PAPERCLIP_HOST_COMMAND_GUARD_ENV]: off })).toBe(false);
    }
  });
});

describe("applyHostCommandGuard", () => {
  it("chains to a prefix configured in the run env", () => {
    const env: Record<string, unknown> = { CLAUDE_CODE_SHELL_PREFIX: "/opt/audit.sh" };
    applyHostCommandGuard(env, "/guard.sh", { CLAUDE_CODE_SHELL_PREFIX: "/inherited.sh" });
    expect(env.CLAUDE_CODE_SHELL_PREFIX).toBe("/guard.sh");
    expect(env[PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV]).toBe("/opt/audit.sh");
  });

  it("chains to an inherited prefix and clears a stale chain value", () => {
    const env: Record<string, unknown> = {};
    applyHostCommandGuard(env, "/guard.sh", { CLAUDE_CODE_SHELL_PREFIX: "/inherited.sh" });
    expect(env[PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV]).toBe("/inherited.sh");

    const again: Record<string, unknown> = { CLAUDE_CODE_SHELL_PREFIX: "/guard.sh" };
    applyHostCommandGuard(again, "/guard.sh", { [PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV]: "/stale.sh" });
    expect(again[PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV]).toBe("");
  });
});

describe("guard script", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-host-guard-"));
    dirs.push(dir);
    return dir;
  }

  it("installs idempotently under a content-hash name with mode 0700", async () => {
    const dir = await tempDir();
    const first = await installHostCommandGuard({ dir });
    const second = await installHostCommandGuard({ dir });
    expect(second).toBe(first);
    expect(path.basename(first)).toMatch(/^host-command-guard-[0-9a-f]{16}\.sh$/);
    expect((await fs.stat(first)).mode & 0o777).toBe(0o700);
    await expect(fs.readFile(first, "utf8")).resolves.toBe(buildHostCommandGuardScript());
  });

  it("refuses blocked commands with exit 126 and runs allowed ones", async () => {
    const guard = await installHostCommandGuard({ dir: await tempDir() });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", [PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV]: "" };

    const refused = await execFileAsync(guard, ["timeout 600 pnpm typecheck"], { env }).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );
    expect(refused?.code).toBe(126);
    expect(refused?.stderr).toContain(HOST_COMMAND_GUARD_REFUSAL_MESSAGE);

    const refusedWait = await execFileAsync(guard, ["for i in 1 2; do gh run view 1; sleep 30; done"], { env }).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );
    expect(refusedWait?.code).toBe(126);
    expect(refusedWait?.stderr).toContain(HOST_WAIT_GUARD_REFUSAL_MESSAGE);

    const allowed = await execFileAsync(guard, ['echo "fix build"'], { env });
    expect(allowed.stdout).toBe("fix build\n");
  });

  it("chains allowed commands to the previous prefix", async () => {
    const dir = await tempDir();
    const guard = await installHostCommandGuard({ dir });
    const next = path.join(dir, "next.sh");
    await fs.writeFile(next, '#!/bin/sh\necho "next:$1"\n', { mode: 0o700 });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", [PAPERCLIP_HOST_GUARD_NEXT_PREFIX_ENV]: next };
    const result = await execFileAsync(guard, ["git status"], { env });
    expect(result.stdout).toBe("next:git status\n");
  });
});

describe("prepareLocalHostCommandGuard", () => {
  it("does nothing when the instance setting turned the guard off", async () => {
    const env: Record<string, unknown> = { [PAPERCLIP_HOST_COMMAND_GUARD_ENV]: "off" };
    const logs: string[] = [];
    const result = await prepareLocalHostCommandGuard({
      env,
      onLog: async (_stream, chunk) => { logs.push(chunk); },
      hostEnv: {},
    });
    expect(result).toBeNull();
    expect(env.CLAUDE_CODE_SHELL_PREFIX).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it("installs under the instance root and points the shell prefix at it", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-host-guard-home-"));
    try {
      const env: Record<string, unknown> = {};
      const result = await prepareLocalHostCommandGuard({
        env,
        onLog: async () => {},
        hostEnv: { PAPERCLIP_HOME: home, PAPERCLIP_INSTANCE_ID: "test" },
      });
      expect(result).not.toBeNull();
      expect(result!.startsWith(home)).toBe(true);
      expect(env.CLAUDE_CODE_SHELL_PREFIX).toBe(result);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
