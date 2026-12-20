import { branchFor, type DeployProdConfig } from "./config.js";
import { Git, compareVersions, globToRegExp, type ExecFn } from "./exec.js";
import type { DeployTask } from "./jira-ops.js";

export interface ProdRelease {
  name: string;
  hash: string;
}

/**
 * The frozen release to publish: the highest release branch (by version)
 * that is not yet an ancestor of the target branch. Null: nothing to publish.
 */
export async function frozenRelease(git: Git, config: DeployProdConfig): Promise<ProdRelease | null> {
  const pattern = globToRegExp(config.releasePattern);
  const target = `${config.remote}/${config.targetBranch}`;
  const releases = (await git.remoteBranches(config.remote)).filter((b) => pattern.test(b)).sort(compareVersions).reverse();
  for (const name of releases) {
    const ref = `${config.remote}/${name}`;
    if (await git.isAncestor(ref, target)) continue;
    return { name, hash: await git.out(["rev-parse", ref]) };
  }
  return null;
}

/**
 * Publishes the release to the target branch by fast-forward only. Throws on
 * any git error or when the release does not fast-forward the target.
 */
export async function publishRelease(git: Git, config: DeployProdConfig, release: ProdRelease): Promise<void> {
  const target = `${config.remote}/${config.targetBranch}`;
  if (!(await git.isAncestor(target, release.hash))) {
    throw new Error(`${release.name} does not fast-forward ${config.targetBranch}; refusing to publish`);
  }
  // Pushing a descendant of the remote tip is a fast-forward; no --force ever.
  await git.run(["push", config.remote, `${release.hash}:refs/heads/${config.targetBranch}`]);
}

/** Runs the post-deploy SSH commands, one at a time; throws on the first failure. */
export async function runPostDeploy(exec: ExecFn, config: DeployProdConfig): Promise<void> {
  for (const command of config.sshCommands) {
    const result = await exec(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "StrictHostKeyChecking=yes", config.sshTarget, command],
      { timeoutMs: 900_000 },
    );
    if (result.code !== 0) throw new Error(`ssh ${config.sshTarget} "${command}" failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
}

export type ProbeFn = (url: string) => Promise<number>;

export async function validateDeploy(probe: ProbeFn, config: DeployProdConfig): Promise<void> {
  if (!config.validateUrl) return;
  const status = await probe(config.validateUrl);
  if (!config.validateStatuses.includes(status)) {
    throw new Error(`validation ${config.validateUrl} answered ${status}, expected ${config.validateStatuses.join("/")}`);
  }
}

/**
 * Whether a task's work is in the published release: its branch tip is an
 * ancestor of the release, or the release history has its canonical merge.
 */
export async function taskInRelease(git: Git, config: DeployProdConfig, task: DeployTask, releaseHash: string): Promise<boolean> {
  const branch = branchFor(config.branchPattern, task.key);
  const branchRef = `${config.remote}/${branch}`;
  if ((await git.resolve(branchRef)) && (await git.isAncestor(branchRef, releaseHash))) return true;
  const found = await git.out(["log", "--merges", "--format=%H", "-1", "--fixed-strings", `--grep=Merge branch '${branch}'`, releaseHash]);
  return found.length > 0;
}
