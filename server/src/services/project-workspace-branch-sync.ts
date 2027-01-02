import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projectWorkspaces } from "@paperclipai/db";
import type {
  ProjectWorkspaceBranchSync,
  ProjectWorkspaceBranchSyncState,
  ProjectWorkspaceBranchSyncStatus,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { scrubGitCredentialText, type GitRemoteAuthProvider } from "./git-credentials.js";

/**
 * Keeps a project workspace checkout on a configured remote branch.
 *
 * The configuration and the last outcome live under `metadata.branchSync` of the project
 * workspace row. A sync fetches and fast-forwards. When an agent left the checkout on another
 * branch (or a detached HEAD) with a clean tree, the sync switches it back to the configured
 * branch, because agents read instructions from this checkout and must never read a task
 * branch. Local changes, local commits on the configured branch, a diverged history, and a
 * detached HEAD whose commits exist on no ref are recorded and left untouched.
 *
 * There is no timer. Run preparation calls {@link syncCompanyProjectWorkspaceBranches}, so a
 * checkout is refreshed when an agent is about to work and stays idle otherwise.
 * `intervalMinutes` spaces those syncs out; 0 syncs before every run.
 */

const execFile = promisify(execFileCallback);
const METADATA_KEY = "branchSync";
/** Repo-only workspaces store this placeholder instead of a local checkout path. */
const REPO_ONLY_CWD_SENTINEL = "/__paperclip_repo_only__";
const LOCAL_GIT_TIMEOUT_MS = 15_000;
const NETWORK_GIT_TIMEOUT_MS = 120_000;
const STATUSES = new Set<ProjectWorkspaceBranchSyncStatus>([
  "synced", "up_to_date", "local_changes", "ahead", "diverged", "branch_mismatch", "error",
]);

type BranchSyncConfigPatch = { enabled: boolean; branch: string; intervalMinutes?: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readState(value: unknown): ProjectWorkspaceBranchSyncState | null {
  if (!isRecord(value)) return null;
  const status = value.status as ProjectWorkspaceBranchSyncStatus;
  const lastAttemptAt = readString(value.lastAttemptAt);
  if (!STATUSES.has(status) || !lastAttemptAt) return null;
  return {
    status,
    headCommit: readString(value.headCommit),
    remoteCommit: readString(value.remoteCommit),
    message: readString(value.message),
    lastAttemptAt,
    lastSyncedAt: readString(value.lastSyncedAt),
  };
}

export function readProjectWorkspaceBranchSync(
  metadata: Record<string, unknown> | null | undefined,
): ProjectWorkspaceBranchSync | null {
  const raw = isRecord(metadata?.[METADATA_KEY]) ? metadata[METADATA_KEY] as Record<string, unknown> : null;
  const branch = readString(raw?.branch);
  if (!raw || !branch) return null;
  const interval = typeof raw.intervalMinutes === "number" && Number.isInteger(raw.intervalMinutes) && raw.intervalMinutes > 0
    ? raw.intervalMinutes : 0;
  return { enabled: raw.enabled === true, branch, intervalMinutes: interval, state: readState(raw.state) };
}

/**
 * Apply a configuration patch to workspace metadata. The last outcome is kept while the
 * branch stays the same, so saving the form does not hide the current commit.
 */
export function mergeProjectWorkspaceBranchSync(
  metadata: Record<string, unknown> | null | undefined,
  patch: BranchSyncConfigPatch | null,
): Record<string, unknown> | null {
  const next = isRecord(metadata) ? { ...metadata } : {};
  if (patch === null) {
    delete next[METADATA_KEY];
  } else {
    const current = readProjectWorkspaceBranchSync(metadata);
    const branch = patch.branch.trim();
    next[METADATA_KEY] = {
      enabled: patch.enabled,
      branch,
      intervalMinutes: patch.intervalMinutes ?? current?.intervalMinutes ?? 0,
      state: current && current.branch === branch ? current.state : null,
    };
  }
  return Object.keys(next).length > 0 ? next : null;
}

export function isProjectWorkspaceBranchSyncDue(sync: ProjectWorkspaceBranchSync | null, now: Date): boolean {
  if (!sync?.enabled) return false;
  if (sync.intervalMinutes <= 0 || !sync.state) return true;
  const last = Date.parse(sync.state.lastAttemptAt);
  return !Number.isFinite(last) || now.getTime() - last >= sync.intervalMinutes * 60_000;
}

async function git(cwd: string, args: string[], options: { timeout?: number; env?: Record<string, string>; configArgs?: string[] } = {}) {
  const { stdout } = await execFile("git", [...(options.configArgs ?? []), "-C", cwd, ...args], {
    timeout: options.timeout ?? LOCAL_GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

async function gitSucceeds(cwd: string, args: string[]) {
  return git(cwd, args).then(() => true, () => false);
}

function errorText(error: unknown) {
  const raw = error && typeof error === "object" && "stderr" in error && readString((error as { stderr?: unknown }).stderr)
    ? String((error as { stderr: unknown }).stderr)
    : error instanceof Error ? error.message : String(error);
  return scrubGitCredentialText(raw.trim()).slice(0, 500);
}

/**
 * Switch a clean checkout back to the configured branch. Work on another named branch stays
 * on that branch, so the switch loses nothing; a detached HEAD is left alone when its commit
 * is on no ref, because switching away would orphan it. Returns the reason when it refuses.
 */
async function restoreConfiguredBranch(cwd: string, branch: string, currentBranch: string | null): Promise<string | null> {
  const where = currentBranch ? `branch "${currentBranch}"` : "a detached HEAD";
  const changes = await git(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  if (changes) {
    const count = changes.split("\n").filter(Boolean).length;
    return `The checkout is on ${where}, not "${branch}", and ${count} tracked file(s) have local changes. Commit or discard them to resume syncing.`;
  }
  if (!currentBranch) {
    const refs = await git(cwd, ["for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes"]);
    if (!refs) return `The checkout is on a detached HEAD whose commit is on no branch, not "${branch}". Nothing was changed.`;
  }
  const hasLocalBranch = await gitSucceeds(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  await git(cwd, hasLocalBranch
    ? ["switch", "--quiet", branch]
    : ["switch", "--quiet", "--create", branch, "--track", `origin/${branch}`]);
  return null;
}

/**
 * Fetch `origin/<branch>` and fast-forward the checkout when that is safe. Switches a clean
 * checkout back to the configured branch; never resets, stashes, or merges with a new commit.
 */
export async function syncCheckoutToRemoteBranch(input: {
  cwd: string;
  branch: string;
  now?: Date;
  previous?: ProjectWorkspaceBranchSyncState | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
}): Promise<ProjectWorkspaceBranchSyncState> {
  const attemptedAt = (input.now ?? new Date()).toISOString();
  let headCommit: string | null = null;
  let remoteCommit: string | null = null;
  const result = (status: ProjectWorkspaceBranchSyncStatus, message: string | null, synced = false) => ({
    status,
    headCommit,
    remoteCommit,
    message,
    lastAttemptAt: attemptedAt,
    lastSyncedAt: synced ? attemptedAt : input.previous?.lastSyncedAt ?? null,
  });
  try {
    headCommit = await git(input.cwd, ["rev-parse", "--verify", "HEAD"]);
    const originUrl = await git(input.cwd, ["remote", "get-url", "origin"]);
    // Without a resolvable credential the fetch falls back to the host's own git setup.
    const auth = input.resolveGitAuth ? await input.resolveGitAuth(originUrl).catch(() => null) : null;
    const remoteRef = `refs/remotes/origin/${input.branch}`;
    await git(input.cwd, ["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${input.branch}:${remoteRef}`], {
      timeout: NETWORK_GIT_TIMEOUT_MS,
      env: auth?.env,
      configArgs: auth?.configArgs,
    });
    remoteCommit = await git(input.cwd, ["rev-parse", "--verify", `${remoteRef}^{commit}`]);
    const currentBranch = await git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null);
    let restoredFrom: string | null = null;
    if (currentBranch !== input.branch) {
      const refusal = await restoreConfiguredBranch(input.cwd, input.branch, currentBranch);
      if (refusal) return result("branch_mismatch", refusal);
      restoredFrom = currentBranch ? `branch "${currentBranch}"` : "a detached HEAD";
      headCommit = await git(input.cwd, ["rev-parse", "--verify", "HEAD"]);
    }
    const restoredNote = restoredFrom ? `Switched the checkout back to "${input.branch}" from ${restoredFrom}.` : null;
    if (headCommit === remoteCommit) return result("up_to_date", restoredNote, true);
    if (!await gitSucceeds(input.cwd, ["merge-base", "--is-ancestor", "HEAD", remoteRef])) {
      return await gitSucceeds(input.cwd, ["merge-base", "--is-ancestor", remoteRef, "HEAD"])
        ? result("ahead", `The checkout has local commits that are not on origin/${input.branch}. Nothing was changed.`)
        : result("diverged", `The checkout and origin/${input.branch} have diverged. Nothing was changed.`);
    }
    const changes = await git(input.cwd, ["status", "--porcelain", "--untracked-files=no"]);
    if (changes) {
      const count = changes.split("\n").filter(Boolean).length;
      return result("local_changes", `${count} tracked file(s) have local changes. Commit or discard them to resume syncing.`);
    }
    await git(input.cwd, ["merge", "--ff-only", "--quiet", remoteRef]);
    headCommit = await git(input.cwd, ["rev-parse", "--verify", "HEAD"]);
    return result("synced", restoredNote, true);
  } catch (error) {
    if (headCommit) headCommit = await git(input.cwd, ["rev-parse", "--verify", "HEAD"]).catch(() => headCommit);
    return result("error", errorText(error));
  }
}

async function persistState(db: Db, row: { id: string; companyId: string }, branch: string, state: ProjectWorkspaceBranchSyncState) {
  // Write only the outcome, and only while the same branch is still configured, so a
  // concurrent configuration change is never overwritten.
  await db
    .update(projectWorkspaces)
    .set({
      metadata: sql`jsonb_set(${projectWorkspaces.metadata}, '{branchSync,state}', ${JSON.stringify(state)}::jsonb, true)`,
    })
    .where(and(
      eq(projectWorkspaces.id, row.id),
      eq(projectWorkspaces.companyId, row.companyId),
      sql`${projectWorkspaces.metadata} -> 'branchSync' ->> 'branch' = ${branch}`,
    ));
}

const inFlight = new Map<string, Promise<ProjectWorkspaceBranchSyncState | null>>();

/** Sync one workspace row now, coalescing with a sync already running for it. */
export function syncProjectWorkspaceBranch(
  db: Db,
  row: Pick<typeof projectWorkspaces.$inferSelect, "id" | "companyId" | "cwd" | "metadata">,
  options: { resolveGitAuth?: GitRemoteAuthProvider | null; now?: Date } = {},
): Promise<ProjectWorkspaceBranchSyncState | null> {
  const sync = readProjectWorkspaceBranchSync(row.metadata as Record<string, unknown> | null);
  const cwd = readString(row.cwd);
  if (!sync || !cwd || cwd === REPO_ONLY_CWD_SENTINEL) return Promise.resolve(null);
  const existing = inFlight.get(row.id);
  if (existing) return existing;
  const attempt = (async () => {
    const state = await syncCheckoutToRemoteBranch({
      cwd,
      branch: sync.branch,
      previous: sync.state,
      now: options.now,
      resolveGitAuth: options.resolveGitAuth,
    });
    await persistState(db, row, sync.branch, state);
    if (state.status !== "synced" && state.status !== "up_to_date") {
      logger.warn({ projectWorkspaceId: row.id, status: state.status, message: state.message }, "project workspace branch sync left the checkout unchanged");
    }
    return state;
  })().finally(() => inFlight.delete(row.id));
  inFlight.set(row.id, attempt);
  return attempt;
}

/**
 * Before a run, bring every due branch-synced workspace of the company up to date. Agents
 * read shared checkouts such as governance repositories from any project, so this is not
 * limited to the run's own project. Failures are recorded on the workspace and never fail
 * the run.
 */
export async function syncCompanyProjectWorkspaceBranches(
  db: Db,
  companyId: string,
  options: { resolveGitAuth?: GitRemoteAuthProvider | null; now?: Date } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  try {
    const rows = await db
      .select({ id: projectWorkspaces.id, companyId: projectWorkspaces.companyId, cwd: projectWorkspaces.cwd, metadata: projectWorkspaces.metadata })
      .from(projectWorkspaces)
      .where(and(
        eq(projectWorkspaces.companyId, companyId),
        sql`${projectWorkspaces.metadata} -> 'branchSync' ->> 'enabled' = 'true'`,
      ));
    const due = rows.filter((row) =>
      isProjectWorkspaceBranchSyncDue(readProjectWorkspaceBranchSync(row.metadata as Record<string, unknown> | null), now));
    await Promise.all(due.map((row) => syncProjectWorkspaceBranch(db, row, { ...options, now }).catch((error) => {
      logger.warn({ err: error, projectWorkspaceId: row.id }, "project workspace branch sync failed");
      return null;
    })));
  } catch (error) {
    logger.warn({ err: error, companyId }, "project workspace branch sync skipped");
  }
}
