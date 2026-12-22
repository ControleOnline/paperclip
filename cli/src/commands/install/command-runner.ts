import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type CommandRunner = (
  file: string,
  args: string[],
  options?: Parameters<typeof execFileAsync>[2],
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Runs a command and captures its output. Unlike execFile, output beyond
 * maxBuffer does not abort the command: only the most recent maxBuffer bytes of
 * each stream are kept, so chatty builds (pnpm install, tar, package builds)
 * cannot fail an update with "maxBuffer length exceeded".
 */
export async function runCommandWithDiagnostics(
  file: string,
  args: string[],
  options?: Parameters<typeof execFileAsync>[2],
): Promise<{ stdout: string; stderr: string }> {
  const limit = typeof options?.maxBuffer === "number" && options.maxBuffer > 0 ? options.maxBuffer : 1024 * 1024;
  const timeoutMs = typeof options?.timeout === "number" && options.timeout > 0 ? options.timeout : 0;
  return await new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options?.cwd as string | undefined,
      env: options?.env as NodeJS.ProcessEnv | undefined,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const capture = () => {
      let chunks: Buffer[] = [];
      let size = 0;
      return {
        push(chunk: Buffer) {
          chunks.push(chunk);
          size += chunk.length;
          while (size > limit && chunks.length > 1) size -= chunks.shift()!.length;
          if (size > limit) {
            chunks = [chunks[0]!.subarray(chunks[0]!.length - limit)];
            size = limit;
          }
        },
        text: () => Buffer.concat(chunks).toString("utf8"),
      };
    };
    const out = capture();
    const err = capture();
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs) : null;
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      const stdout = out.text();
      const stderr = err.text();
      if (code === 0 && !timedOut) return resolve({ stdout, stderr });
      const reason = timedOut ? `timed out after ${timeoutMs}ms` : signal ? `killed by ${signal}` : `exited with code ${code}`;
      const tail = stderr.trim().split("\n").slice(-40).join("\n");
      const error = new Error(`Command failed: ${file} ${args.join(" ")} (${reason})${tail ? `\n${tail}` : ""}`) as Error & { stdout?: string; stderr?: string; code?: number | null };
      error.stdout = stdout;
      error.stderr = stderr;
      error.code = code;
      reject(error);
    });
  });
}

export async function runGitHubCurl(
  args: string[],
  runCommand: CommandRunner,
  options?: Parameters<CommandRunner>[2],
): Promise<{ stdout: string; stderr: string }> {
  // Anonymous GitHub requests are rate-limited per source IP (CI runners and
  // corporate NAT exhaust the shared quota); honor an ambient token when present.
  // The token travels via a curl --config file so it never appears in process args.
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!token) return runCommand("curl", args, options);
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclipai-gh-"));
  const configFile = path.join(configDir, "headers");
  try {
    fs.writeFileSync(configFile, `header = "Authorization: Bearer ${token}"\n`, { mode: 0o600 });
    return await runCommand("curl", ["--config", configFile, ...args], options);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}
