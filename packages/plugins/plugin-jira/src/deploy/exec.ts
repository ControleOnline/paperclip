import { execFile } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell. Tests inject a fake for ssh/composer. */
export type ExecFn = (file: string, args: string[], options: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

export const defaultExec: ExecFn = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 300_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && code !== 0 ? error.message : "")) });
      },
    );
  });

export class CommandError extends Error {
  constructor(readonly command: string, readonly result: ExecResult) {
    super(`${command} failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  }
}

/** Thin git wrapper bound to one working directory. */
export class Git {
  constructor(private readonly exec: ExecFn, readonly cwd: string) {}

  async run(args: string[], allowFailure = false): Promise<ExecResult> {
    const result = await this.exec("git", args, { cwd: this.cwd });
    if (result.code !== 0 && !allowFailure) throw new CommandError(`git ${args.join(" ")}`, result);
    return result;
  }

  async out(args: string[]): Promise<string> {
    return (await this.run(args)).stdout.trim();
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.run(["merge-base", "--is-ancestor", ancestor, descendant], true);
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    throw new CommandError(`git merge-base --is-ancestor ${ancestor} ${descendant}`, result);
  }

  async resolve(ref: string): Promise<string | null> {
    const result = await this.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], true);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  /** Remote branch names (without the remote prefix) of `remote`. */
  async remoteBranches(remote: string): Promise<string[]> {
    const out = await this.out(["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/`]);
    const prefix = `refs/remotes/${remote}/`;
    return out
      .split("\n")
      .filter((line) => line.startsWith(prefix))
      .map((line) => line.slice(prefix.length))
      .filter((name) => name !== "HEAD");
  }
}

/** Glob with `*` (any characters) to a regular expression over a branch name. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Numeric parts of a version-like branch name, for ordering releases. */
export function versionKey(name: string): number[] {
  return (name.match(/\d+/g) ?? []).map(Number);
}

export function compareVersions(a: string, b: string): number {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i += 1) {
    const diff = (ka[i] ?? -1) - (kb[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}
