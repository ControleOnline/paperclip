import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { branchFor, type DeployHlgConfig } from "./config.js";
import { CommandError, Git, globToRegExp, type ExecFn } from "./exec.js";
import type { DeployTask } from "./jira-ops.js";

export interface HlgTaskOutcome {
  key: string;
  branch: string;
  status: "merged" | "skipped";
  reason?: string;
  mergeHash?: string;
}

export interface HlgGitResult {
  /** Tip pushed to the target branch, or null when nothing was merged. */
  pushedHash: string | null;
  outcomes: HlgTaskOutcome[];
}

const COMPOSER_LOCK = "composer.lock";

/**
 * Remote branches matching the forbidden patterns, as `remote/name` refs.
 * The target branch itself is never forbidden.
 */
async function forbiddenRefs(git: Git, config: DeployHlgConfig): Promise<string[]> {
  const patterns = config.forbiddenBaseBranches.map(globToRegExp);
  const branches = await git.remoteBranches(config.remote);
  return branches.filter((b) => b !== config.targetBranch && patterns.some((p) => p.test(b))).map((b) => `${config.remote}/${b}`);
}

/**
 * A task branch must only carry its own work on top of the target branch.
 * It is contaminated when, in `target..branch`, there is a merge commit that
 * belongs to a forbidden branch's history (a fast-forward of dev into the
 * task), or a merge whose merged-in parent comes from a forbidden branch and
 * is not yet in the target (dev/master/release merged into the task).
 */
export async function contamination(git: Git, target: string, branchRef: string, forbidden: string[]): Promise<string | null> {
  const merges = (await git.out(["rev-list", "--merges", "--parents", `${target}..${branchRef}`])).split("\n").filter(Boolean);
  for (const line of merges) {
    const [merge, , ...mergedParents] = line.split(" ");
    for (const ref of forbidden) {
      if (await git.isAncestor(merge!, ref)) return `merge ${merge!.slice(0, 10)} comes from ${ref}`;
      for (const parent of mergedParents) {
        if ((await git.isAncestor(parent, ref)) && !(await git.isAncestor(parent, target))) {
          return `merge ${merge!.slice(0, 10)} brings ${ref} history not in ${target}`;
        }
      }
    }
  }
  return null;
}

interface LockPackages {
  [name: string]: string;
}

function lockPackages(raw: string): LockPackages {
  const out: LockPackages = {};
  try {
    const lock = JSON.parse(raw) as { packages?: Array<Record<string, unknown>>; "packages-dev"?: Array<Record<string, unknown>> };
    for (const pkg of [...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])]) {
      const name = typeof pkg.name === "string" ? pkg.name : null;
      if (!name) continue;
      const source = (pkg.source ?? {}) as { reference?: unknown };
      out[name] = `${String(pkg.version ?? "")}#${String(source.reference ?? "")}`;
    }
  } catch {
    // An unreadable lock yields no package; the caller keeps the target's lock.
  }
  return out;
}

async function showFile(git: Git, rev: string, file: string): Promise<string> {
  const result = await git.run(["show", `${rev}:${file}`], true);
  return result.code === 0 ? result.stdout : "";
}

/**
 * Resolves a composer.lock-only conflict: keep the target's lock, then let
 * Composer re-lock the packages the task branch changed (no install).
 */
async function resolveComposerLock(git: Git, exec: ExecFn, config: DeployHlgConfig, branchRef: string): Promise<string | null> {
  const base = await git.out(["merge-base", "HEAD", branchRef]);
  const before = lockPackages(await showFile(git, base, COMPOSER_LOCK));
  const after = lockPackages(await showFile(git, branchRef, COMPOSER_LOCK));
  const changed = Object.keys(after).filter((name) => after[name] !== before[name]).sort();
  await git.run(["checkout", "--ours", "--", COMPOSER_LOCK]);
  if (changed.length > 0) {
    const result = await exec(config.composerCommand, ["update", ...changed, "--no-install", "--no-interaction", "--no-scripts", "--no-plugins"], {
      cwd: git.cwd,
      timeoutMs: 600_000,
    });
    if (result.code !== 0) return `composer update failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`;
    // The re-locked file must still be valid JSON before it is committed.
    JSON.parse(await readFile(path.join(git.cwd, COMPOSER_LOCK), "utf8"));
  }
  await git.run(["add", "--", COMPOSER_LOCK]);
  return null;
}

/**
 * Merges every approved task branch into the target branch in a throwaway
 * worktree and pushes once. Per-task problems skip that task; any git error
 * outside a single merge aborts the round (thrown).
 */
export async function runHlgGit(exec: ExecFn, config: DeployHlgConfig, tasks: DeployTask[], date: string): Promise<HlgGitResult> {
  const repo = new Git(exec, config.repoPath);
  const remote = config.remote;
  const target = `${remote}/${config.targetBranch}`;
  await repo.run(["fetch", "--prune", remote]);
  if (!(await repo.resolve(target))) throw new Error(`target branch ${target} does not exist`);
  const forbidden = await forbiddenRefs(repo, config);

  const workdir = await mkdtemp(path.join(tmpdir(), "paperclip-deploy-hlg-"));
  const outcomes: HlgTaskOutcome[] = [];
  try {
    await repo.run(["worktree", "add", "--detach", workdir, target]);
    const git = new Git(exec, workdir);
    // Commits made by the job carry a neutral identity unless the clone sets one.
    const identity = (await git.run(["config", "user.email"], true)).stdout.trim()
      ? []
      : ["-c", "user.name=Paperclip Deploy", "-c", "user.email=deploy@paperclip.invalid"];

    for (const task of tasks) {
      const branch = branchFor(config.branchPattern, task.key);
      const branchRef = `${remote}/${branch}`;
      const skip = (reason: string) => outcomes.push({ key: task.key, branch, status: "skipped", reason });
      if (!(await git.resolve(branchRef))) {
        skip(`branch ${branchRef} not found`);
        continue;
      }
      if (await git.isAncestor(branchRef, "HEAD")) {
        skip(`already contained in ${config.targetBranch}`);
        continue;
      }
      const dirty = await contamination(git, "HEAD", branchRef, forbidden);
      if (dirty) {
        skip(dirty);
        continue;
      }
      const message = `Merge branch '${branch}' into ${config.targetBranch}`;
      const merge = await git.run([...identity, "merge", "--no-ff", "--no-edit", "-m", message, branchRef], true);
      if (merge.code !== 0) {
        const conflicted = (await git.out(["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
        let reason: string | null = conflicted.length > 0 ? `conflict in ${conflicted.join(", ")}` : `merge failed: ${merge.stderr.trim().slice(0, 300)}`;
        if (conflicted.length === 1 && conflicted[0] === COMPOSER_LOCK && config.composerLockPolicy === "prefer-target-and-update") {
          try {
            reason = await resolveComposerLock(git, exec, config, branchRef);
            if (!reason) await git.run([...identity, "commit", "--no-edit", "-m", message]);
          } catch (error) {
            reason = `composer.lock resolution failed: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        if (reason) {
          await git.run(["merge", "--abort"], true);
          await git.run(["reset", "--hard", "HEAD"], true);
          skip(reason);
          continue;
        }
      }
      outcomes.push({ key: task.key, branch, status: "merged", mergeHash: await git.out(["rev-parse", "HEAD"]) });
    }

    const merged = outcomes.filter((o) => o.status === "merged");
    if (merged.length === 0) return { pushedHash: null, outcomes };
    // Never forced: a concurrent push to the target makes this fail and aborts the round.
    await git.run(["push", remote, `HEAD:refs/heads/${config.targetBranch}`]);
    return { pushedHash: await git.out(["rev-parse", "HEAD"]), outcomes };
  } catch (error) {
    if (error instanceof CommandError) throw new Error(`deploy HLG ${date}: ${error.message}`);
    throw error;
  } finally {
    await repo.run(["worktree", "remove", "--force", workdir], true);
    await rm(workdir, { recursive: true, force: true });
    await repo.run(["worktree", "prune"], true);
  }
}
