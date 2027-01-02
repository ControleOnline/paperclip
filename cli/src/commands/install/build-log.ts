import fs from "node:fs";
import path from "node:path";
import type { resolveInstallStorePaths } from "../../install-store.js";
import type { CommandRunner } from "./command-runner.js";

const RETAINED_BUILD_LOGS = 5;

/** Keeps every command and its full output of a source build, so a failed update can be diagnosed. */
export function createBuildLog(paths: ReturnType<typeof resolveInstallStorePaths>, identifier: string) {
  const logsDir = path.join(paths.cliRoot, "logs");
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logsDir, `git-build-${identifier}-${Date.now()}.log`);
  fs.writeFileSync(logPath, "", { mode: 0o600 });
  const builds = fs.readdirSync(logsDir).filter((entry) => entry.startsWith("git-build-") && entry.endsWith(".log")).sort((a, b) => fs.statSync(path.join(logsDir, b)).mtimeMs - fs.statSync(path.join(logsDir, a)).mtimeMs);
  for (const stale of builds.slice(RETAINED_BUILD_LOGS)) fs.rmSync(path.join(logsDir, stale), { force: true });
  const append = (text: string) => fs.appendFileSync(logPath, text.endsWith("\n") ? text : `${text}\n`);
  const wrap = (runCommand: CommandRunner): CommandRunner => async (file, args, options) => {
    append(`$ ${file} ${args.join(" ")}`);
    try {
      const result = await runCommand(file, args, options);
      if (result.stdout) append(result.stdout);
      if (result.stderr) append(result.stderr);
      return result;
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      if (failure.stdout) append(failure.stdout);
      if (failure.stderr) append(failure.stderr);
      append(`! ${failure.message ?? String(error)}`);
      throw error;
    }
  };
  return { logPath, wrap };
}
