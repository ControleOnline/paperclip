import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companies, createDb, projects, projectWorkspaces, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import {
  isProjectWorkspaceBranchSyncDue,
  mergeProjectWorkspaceBranchSync,
  readProjectWorkspaceBranchSync,
  syncCheckoutToRemoteBranch,
  syncCompanyProjectWorkspaceBranches,
} from "../services/project-workspace-branch-sync.js";
import { projectService } from "../services/projects.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const execFile = promisify(execFileCallback);
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
};

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execFile("git", ["-C", cwd, ...args], { env: gitEnv });
  return stdout.trim();
}

/** Line endings follow the host's git settings, so compare content only. */
async function readGovernance(cwd: string) {
  return (await readFile(path.join(cwd, "GOVERNANCE.md"), "utf8")).replaceAll("\r\n", "\n");
}

async function commitFile(cwd: string, file: string, content: string) {
  await writeFile(path.join(cwd, file), content);
  await git(cwd, "add", file);
  await git(cwd, "commit", "-q", "-m", `update ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

/** A bare origin, the synced checkout, and a second clone that plays the merged pull request. */
async function createRepositories(root: string) {
  const origin = path.join(root, "origin.git");
  const checkout = path.join(root, "checkout");
  const upstream = path.join(root, "upstream");
  await execFile("git", ["init", "-q", "--bare", "-b", "master", origin], { env: gitEnv });
  await execFile("git", ["clone", "-q", origin, upstream], { env: gitEnv });
  await git(upstream, "symbolic-ref", "HEAD", "refs/heads/master");
  await commitFile(upstream, "GOVERNANCE.md", "v1\n");
  await git(upstream, "push", "-q", "origin", "master");
  await execFile("git", ["clone", "-q", "-b", "master", origin, checkout], { env: gitEnv });
  return {
    checkout,
    pushUpstream: async (content: string) => {
      const sha = await commitFile(upstream, "GOVERNANCE.md", content);
      await git(upstream, "push", "-q", "origin", "master");
      return sha;
    },
  };
}

describe("syncCheckoutToRemoteBranch", () => {
  const roots: string[] = [];
  const newRoot = async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperclip-branch-sync-"));
    roots.push(root);
    return root;
  };
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("fast-forwards a clean checkout to the merged commit", async () => {
    const repos = await createRepositories(await newRoot());
    const merged = await repos.pushUpstream("v2\n");
    const now = new Date("2026-12-06T12:00:00.000Z");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master", now });

    expect(state).toMatchObject({ status: "synced", headCommit: merged, remoteCommit: merged,
      lastSyncedAt: now.toISOString(), lastAttemptAt: now.toISOString(), message: null });
    expect(await readGovernance(repos.checkout)).toBe("v2\n");
  });

  it("reports up_to_date when the checkout already has the remote head", async () => {
    const repos = await createRepositories(await newRoot());
    const head = await git(repos.checkout, "rev-parse", "HEAD");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "up_to_date", headCommit: head, remoteCommit: head });
  });

  it("leaves local changes untouched", async () => {
    const repos = await createRepositories(await newRoot());
    const before = await git(repos.checkout, "rev-parse", "HEAD");
    const merged = await repos.pushUpstream("v2\n");
    await writeFile(path.join(repos.checkout, "GOVERNANCE.md"), "local edit\n");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "local_changes", headCommit: before, remoteCommit: merged, lastSyncedAt: null });
    expect(await readGovernance(repos.checkout)).toBe("local edit\n");
  });

  it("does not rewrite a diverged history", async () => {
    const repos = await createRepositories(await newRoot());
    const merged = await repos.pushUpstream("v2\n");
    const local = await commitFile(repos.checkout, "LOCAL.md", "local commit\n");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "diverged", headCommit: local, remoteCommit: merged });
    expect(await git(repos.checkout, "rev-parse", "HEAD")).toBe(local);
  });

  it("reports local commits that are not on the remote", async () => {
    const repos = await createRepositories(await newRoot());
    const local = await commitFile(repos.checkout, "LOCAL.md", "local commit\n");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "ahead", headCommit: local });
  });

  it("switches a clean checkout back from a task branch and fast-forwards it", async () => {
    const repos = await createRepositories(await newRoot());
    const merged = await repos.pushUpstream("v2\n");
    await git(repos.checkout, "checkout", "-q", "-b", "task-865");
    const taskCommit = await commitFile(repos.checkout, "TASK.md", "task work\n");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "synced", headCommit: merged, remoteCommit: merged });
    expect(state.message).toContain('from branch "task-865"');
    expect(await git(repos.checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("master");
    expect(await readGovernance(repos.checkout)).toBe("v2\n");
    // The task work stays on its own branch.
    expect(await git(repos.checkout, "rev-parse", "task-865")).toBe(taskCommit);
  });

  it("keeps another branch checked out while it has local changes", async () => {
    const repos = await createRepositories(await newRoot());
    await repos.pushUpstream("v2\n");
    await git(repos.checkout, "checkout", "-q", "-b", "experiment");
    await writeFile(path.join(repos.checkout, "GOVERNANCE.md"), "local edit\n");
    const before = await git(repos.checkout, "rev-parse", "HEAD");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "branch_mismatch", headCommit: before });
    expect(await git(repos.checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("experiment");
    expect(await readGovernance(repos.checkout)).toBe("local edit\n");
  });

  it("switches back from a detached HEAD that is on a branch", async () => {
    const repos = await createRepositories(await newRoot());
    const merged = await repos.pushUpstream("v2\n");
    await git(repos.checkout, "checkout", "-q", "--detach");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "synced", headCommit: merged });
    expect(await git(repos.checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("master");
  });

  it("keeps a detached HEAD whose commit is on no branch", async () => {
    const repos = await createRepositories(await newRoot());
    await repos.pushUpstream("v2\n");
    await git(repos.checkout, "checkout", "-q", "--detach");
    const orphan = await commitFile(repos.checkout, "ORPHAN.md", "detached work\n");

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "master" });

    expect(state).toMatchObject({ status: "branch_mismatch", headCommit: orphan });
    expect(await git(repos.checkout, "rev-parse", "HEAD")).toBe(orphan);
  });

  it("records a failure for a missing remote branch", async () => {
    const repos = await createRepositories(await newRoot());

    const state = await syncCheckoutToRemoteBranch({ cwd: repos.checkout, branch: "does-not-exist" });

    expect(state.status).toBe("error");
    expect(state.message).toBeTruthy();
  });
});

describe("branch sync configuration", () => {
  it("keeps the last outcome while the branch stays the same and clears it on a new branch", () => {
    const state = { status: "synced", headCommit: "abc", remoteCommit: "abc", message: null,
      lastAttemptAt: "2026-12-06T12:00:00.000Z", lastSyncedAt: "2026-12-06T12:00:00.000Z" };
    const metadata = { other: 1, branchSync: { enabled: true, branch: "master", intervalMinutes: 5, state } };

    const sameBranch = mergeProjectWorkspaceBranchSync(metadata, { enabled: false, branch: "master" });
    expect(sameBranch).toEqual({ other: 1, branchSync: { enabled: false, branch: "master", intervalMinutes: 5, state } });

    const newBranch = mergeProjectWorkspaceBranchSync(metadata, { enabled: true, branch: "main", intervalMinutes: 0 });
    expect(readProjectWorkspaceBranchSync(newBranch)).toEqual({ enabled: true, branch: "main", intervalMinutes: 0, state: null });

    expect(mergeProjectWorkspaceBranchSync(metadata, null)).toEqual({ other: 1 });
  });

  it("spaces syncs by the configured interval", () => {
    const sync = { enabled: true, branch: "master", intervalMinutes: 10,
      state: { status: "up_to_date" as const, headCommit: null, remoteCommit: null, message: null,
        lastAttemptAt: "2026-12-06T12:00:00.000Z", lastSyncedAt: null } };
    expect(isProjectWorkspaceBranchSyncDue(sync, new Date("2026-12-06T12:09:00.000Z"))).toBe(false);
    expect(isProjectWorkspaceBranchSyncDue(sync, new Date("2026-12-06T12:10:00.000Z"))).toBe(true);
    expect(isProjectWorkspaceBranchSyncDue({ ...sync, intervalMinutes: 0 }, new Date("2026-12-06T12:00:01.000Z"))).toBe(true);
    expect(isProjectWorkspaceBranchSyncDue({ ...sync, enabled: false }, new Date("2026-12-06T13:00:00.000Z"))).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("project workspace branch sync before runs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let root: string;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-branch-sync-");
    db = createDb(database.connectionString);
    root = await mkdtemp(path.join(tmpdir(), "paperclip-branch-sync-db-"));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await database?.cleanup();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("brings a configured workspace to the merged commit and shows it on the workspace", async () => {
    const companyId = randomUUID();
    const repos = await createRepositories(await mkdtemp(path.join(root, "repo-")));
    await db.insert(companies).values({ id: companyId, name: "Branch sync", issuePrefix: `B${companyId.slice(0, 6)}` });
    const [project] = await db.insert(projects).values({ companyId, name: "Governance" }).returning();
    const service = projectService(db, { captureWorkspaceUpdates: false });
    const created = await service.createWorkspace(project.id, { cwd: repos.checkout, metadata: { keep: "me" } });
    const configured = await service.updateWorkspace(project.id, created!.id, {
      branchSync: { enabled: true, branch: "master", intervalMinutes: 10 },
    });
    expect(configured?.branchSync).toEqual({ enabled: true, branch: "master", intervalMinutes: 10, state: null });

    const merged = await repos.pushUpstream("v2\n");
    const first = new Date("2026-12-06T12:00:00.000Z");
    await syncCompanyProjectWorkspaceBranches(db, companyId, { now: first });

    const [workspace] = await service.listWorkspaces(project.id);
    expect(workspace.branchSync?.state).toMatchObject({ status: "synced", headCommit: merged, lastSyncedAt: first.toISOString() });
    expect(workspace.metadata).toMatchObject({ keep: "me" });
    expect(await readGovernance(repos.checkout)).toBe("v2\n");

    // Within the interval the next run does not fetch again.
    await repos.pushUpstream("v3\n");
    await syncCompanyProjectWorkspaceBranches(db, companyId, { now: new Date("2026-12-06T12:05:00.000Z") });
    expect(await readGovernance(repos.checkout)).toBe("v2\n");

    await syncCompanyProjectWorkspaceBranches(db, companyId, { now: new Date("2026-12-06T12:10:00.000Z") });
    expect(await readGovernance(repos.checkout)).toBe("v3\n");

    // Replacing metadata keeps the sync setting and its last outcome.
    await service.updateWorkspace(project.id, created!.id, { metadata: { keep: "changed" } });
    const [row] = await db.select().from(projectWorkspaces).where(eq(projectWorkspaces.id, created!.id));
    expect(readProjectWorkspaceBranchSync(row.metadata)?.state?.status).toBe("synced");
    expect(row.metadata).toMatchObject({ keep: "changed" });
  });
});
