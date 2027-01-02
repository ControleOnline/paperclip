import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseDeployConfig, branchFor } from "../src/deploy/config.js";
import { defaultExec, type ExecFn } from "../src/deploy/exec.js";
import { latestSlot, parseCron } from "../src/deploy/schedule.js";
import { DEPLOY_HLG_JOB_KEY, DEPLOY_PROD_JOB_KEY } from "../src/manifest.js";
import { createEnv } from "./env.js";
import { STATUSES, type FakeIssue } from "./fake-jira.js";

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
}

function lock(packages: Record<string, string>): string {
  return `${JSON.stringify({ packages: Object.entries(packages).map(([name, version]) => ({ name, version, source: { reference: version } })) })}\n`;
}

/**
 * A bare origin with master/staging/dev, a seeding clone to build branches,
 * and the clone the job uses.
 */
function createRepos() {
  const root = mkdtempSync(path.join(tmpdir(), "jira-deploy-test-"));
  dirs.push(root);
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const clone = path.join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "master", origin);
  git(root, "clone", "-q", origin, seed);
  commitFile(seed, "README.md", "base\n", "base");
  commitFile(seed, "composer.lock", lock({ "acme/a": "1.0.0", "acme/b": "1.0.0" }), "lock");
  git(seed, "push", "-q", "origin", "HEAD:refs/heads/master");
  git(seed, "push", "-q", "origin", "HEAD:refs/heads/staging");
  git(seed, "checkout", "-q", "-b", "dev");
  commitFile(seed, "dev.txt", "dev only\n", "dev work");
  git(seed, "push", "-q", "origin", "dev");
  git(root, "clone", "-q", origin, clone);
  const branchFrom = (base: string, name: string, build: () => void) => {
    git(seed, "checkout", "-q", "-B", name, `origin/${base}`);
    build();
    git(seed, "push", "-q", "-f", "origin", `${name}:refs/heads/${name}`);
    git(seed, "fetch", "-q", "origin");
  };
  return { root, origin, seed, clone, branchFrom, remoteTip: (branch: string) => git(seed, "ls-remote", "origin", `refs/heads/${branch}`).split(/\s/)[0] };
}

function deployConfig(clone: string, overrides: Record<string, unknown> = {}) {
  return {
    deployHlg: {
      enabled: true,
      schedule: "0 12 * * *",
      timezone: "America/Sao_Paulo",
      sourceStatus: "Review",
      targetStatus: "Testing",
      repoPath: clone,
      branchPattern: "task-{key}",
      ...((overrides.deployHlg as object) ?? {}),
    },
    deployProd: {
      enabled: true,
      schedule: "0 19 * * *",
      timezone: "America/Sao_Paulo",
      sourceStatus: "Testing",
      targetStatus: "Done",
      repoPath: clone,
      releasePattern: "release/1.0.*",
      sshTarget: "root@prod.example.invalid",
      sshCommands: ["deploy --fetch", "deploy --run"],
      validateUrl: "https://prod.example.invalid/login",
      ...((overrides.deployProd as object) ?? {}),
    },
  };
}

interface Calls {
  ssh: string[][];
  composer: Array<{ args: string[]; cwd?: string }>;
  probes: string[];
}

function fakeTools(options: { sshFails?: boolean; probeStatus?: number } = {}) {
  const calls: Calls = { ssh: [], composer: [], probes: [] };
  const exec: ExecFn = async (file, args, opts) => {
    if (file === "ssh") {
      calls.ssh.push(args);
      return options.sshFails ? { code: 255, stdout: "", stderr: "connection refused" } : { code: 0, stdout: "ok", stderr: "" };
    }
    if (file === "composer") {
      calls.composer.push({ args, cwd: opts.cwd });
      // Re-lock: the target's lock plus the package versions the task wanted.
      const current = JSON.parse(readFileSync(path.join(opts.cwd!, "composer.lock"), "utf8")) as { packages: Array<{ name: string; version: string }> };
      const packages = Object.fromEntries(current.packages.map((p) => [p.name, p.version]));
      for (const name of args.filter((a) => a.startsWith("acme/"))) packages[name] = "2.0.0";
      writeFileSync(path.join(opts.cwd!, "composer.lock"), lock(packages));
      return { code: 0, stdout: "", stderr: "" };
    }
    return defaultExec(file, args, opts);
  };
  const probe = async (url: string) => {
    calls.probes.push(url);
    return options.probeStatus ?? 302;
  };
  return { calls, exec, probe };
}

/** Jira answers the status search with the issues currently in `status`. */
function filterByStatus(fake: { candidates: (issue: FakeIssue) => boolean }, status: { id: string }) {
  fake.candidates = (issue) => (issue.fields.status as { id: string }).id === status.id;
}

describe("deploy job config", () => {
  it("defaults to the issue's flows and validates the enabled jobs", () => {
    const parsed = parseDeployConfig({ deployHlg: { enabled: true, repoPath: "relative", timezone: "Mars/Base", schedule: "bad" } });
    expect(parsed.hlg.targetBranch).toBe("staging");
    expect(parsed.hlg.sourceStatus).toBe("Aprovado Dev");
    expect(parsed.hlg.forbiddenBaseBranches).toEqual(["dev", "master", "release/*"]);
    expect(parsed.prod.enabled).toBe(false);
    expect(parsed.prod.targetBranch).toBe("master");
    expect(parsed.errors.join("\n")).toMatch(/repoPath must be an absolute path/);
    expect(parsed.errors.join("\n")).toMatch(/not a valid IANA time zone/);
    expect(parsed.errors.join("\n")).toMatch(/schedule/);
    expect(branchFor("task-TMS-{number}", "TMS-42")).toBe("task-TMS-42");
    expect(branchFor("task-{key}", "TMS-42")).toBe("task-TMS-42");
  });

  it("finds the slot in the company's time zone", () => {
    const spec = parseCron("0 12 * * *");
    // 12:00 in São Paulo (UTC-3) is 15:00 UTC.
    expect(latestSlot(spec, "America/Sao_Paulo", new Date("2026-12-20T15:04:00Z"), 30)?.toISOString()).toBe("2026-12-20T15:00:00.000Z");
    expect(latestSlot(spec, "America/Sao_Paulo", new Date("2026-12-20T12:04:00Z"), 30)).toBeNull();
    expect(latestSlot(parseCron("0 12 * * 1-5"), "America/Sao_Paulo", new Date("2026-12-20T15:04:00Z"), 30)).toBeNull(); // a Sunday
  });
});

describe("jira-deploy-hlg job", () => {
  async function setup(overrides: Record<string, unknown> = {}, tools = fakeTools()) {
    const repos = createRepos();
    const env = await createEnv(deployConfig(repos.clone, overrides), { exec: tools.exec, probe: tools.probe });
    filterByStatus(env.fake, STATUSES.review);
    return { ...repos, ...env, tools };
  }

  it("merges clean approved branches, skips the rest, pushes once and moves only the merged tasks", async () => {
    const t = await setup();
    t.branchFrom("master", "task-TMS-1", () => commitFile(t.seed, "one.txt", "1\n", "TMS-1 work"));
    t.branchFrom("master", "task-TMS-2", () => {
      commitFile(t.seed, "two.txt", "2\n", "TMS-2 work");
      git(t.seed, "merge", "-q", "--no-ff", "--no-edit", "origin/dev");
    });
    t.branchFrom("master", "task-TMS-3", () => commitFile(t.seed, "README.md", "task three\n", "TMS-3 conflicting"));
    t.branchFrom("staging", "staging-side", () => commitFile(t.seed, "README.md", "staging change\n", "staging moves"));
    git(t.seed, "push", "-q", "origin", "staging-side:refs/heads/staging");
    t.branchFrom("master", "task-TMS-4", () => commitFile(t.seed, "composer.lock", lock({ "acme/a": "2.0.0", "acme/b": "1.0.0" }), "TMS-4 bumps acme/a"));
    t.branchFrom("staging", "staging-lock", () => commitFile(t.seed, "composer.lock", lock({ "acme/a": "1.0.0", "acme/b": "1.5.0" }), "staging bumps acme/b"));
    git(t.seed, "push", "-q", "origin", "staging-lock:refs/heads/staging");
    for (const [id, key] of [["1", "TMS-1"], ["2", "TMS-2"], ["3", "TMS-3"], ["4", "TMS-4"], ["5", "TMS-5"]] as const) {
      t.fake.addIssue({ id, key, summary: key, status: STATUSES.review });
    }
    t.fake.addIssue({ id: "9", key: "TMS-9", summary: "not approved", status: STATUSES.selected });
    const stagingBefore = t.remoteTip("staging");

    await t.harness.runJob(DEPLOY_HLG_JOB_KEY, { trigger: "manual" });

    const staging = t.remoteTip("staging");
    git(t.seed, "fetch", "-q", "origin");
    expect(staging).not.toBe(stagingBefore);
    const log = git(t.seed, "log", "--format=%s", `${stagingBefore}..${staging}`);
    expect(log).toContain("Merge branch 'task-TMS-1' into staging");
    expect(log).toContain("Merge branch 'task-TMS-4' into staging");
    expect(log).not.toContain("task-TMS-2");
    expect(log).not.toContain("task-TMS-3");
    // composer.lock: staging's acme/b kept, the task's acme/a re-locked by Composer.
    expect(t.tools.calls.composer).toHaveLength(1);
    expect(t.tools.calls.composer[0]!.args).toEqual(["update", "acme/a", "--no-install", "--no-interaction", "--no-scripts", "--no-plugins"]);
    const mergedLock = JSON.parse(git(t.seed, "show", `${staging}:composer.lock`)) as { packages: Array<{ name: string; version: string }> };
    expect(Object.fromEntries(mergedLock.packages.map((p) => [p.name, p.version]))).toEqual({ "acme/a": "2.0.0", "acme/b": "1.5.0" });

    expect(t.fake.transitionsApplied).toEqual([
      { issueId: "1", transitionId: "31" },
      { issueId: "4", transitionId: "31" },
    ]);
    expect(t.fake.postedComments("1")).toHaveLength(1);
    expect(JSON.stringify(t.fake.postedComments("1")[0]!.body)).toContain("mesclada em staging");
    for (const id of ["2", "3", "5", "9"]) expect(t.fake.postedComments(id)).toHaveLength(0);
    const finished = t.harness.logs.find((l) => l.message === "jira deploy HLG finished");
    expect(finished?.meta?.transitioned).toEqual(["TMS-1", "TMS-4"]);
    const skipped = finished?.meta?.skipped as Array<{ key: string; reason: string }>;
    expect(skipped.find((s) => s.key === "TMS-2")?.reason).toMatch(/origin\/dev/);
    expect(skipped.find((s) => s.key === "TMS-3")?.reason).toMatch(/conflict in README.md/);
    expect(skipped.find((s) => s.key === "TMS-5")?.reason).toMatch(/not found/);
    // The throwaway worktree is gone and the clone untouched.
    expect(git(t.clone, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("aborts the round without touching Jira when git fails", async () => {
    const t = await setup({ deployHlg: { repoPath: "/nonexistent/clone" } });
    t.fake.addIssue({ id: "1", key: "TMS-1", summary: "x", status: STATUSES.review });
    await expect(t.harness.runJob(DEPLOY_HLG_JOB_KEY, { trigger: "manual" })).rejects.toThrow(/jira deploy HLG failed/);
    expect(t.fake.transitionsApplied).toEqual([]);
    expect(t.fake.postedComments("1")).toHaveLength(0);
  });

  it("runs on schedule once per slot in the company's time zone", async () => {
    const t = await setup();
    t.branchFrom("master", "task-TMS-1", () => commitFile(t.seed, "one.txt", "1\n", "TMS-1 work"));
    t.fake.addIssue({ id: "1", key: "TMS-1", summary: "x", status: STATUSES.review });
    // Clock starts at 2026-12-04T12:00Z = 09:00 in São Paulo: not due.
    await t.harness.runJob(DEPLOY_HLG_JOB_KEY, { trigger: "schedule" });
    expect(t.fake.transitionsApplied).toEqual([]);
    t.clock.advance(3 * 60 * 60_000 + 5 * 60_000); // 15:05Z = 12:05 local
    await t.harness.runJob(DEPLOY_HLG_JOB_KEY, { trigger: "schedule" });
    expect(t.fake.transitionsApplied).toEqual([{ issueId: "1", transitionId: "31" }]);
    t.fake.setStatus("1", STATUSES.review);
    t.clock.advance(5 * 60_000);
    await t.harness.runJob(DEPLOY_HLG_JOB_KEY, { trigger: "schedule" });
    expect(t.fake.transitionsApplied).toHaveLength(1);
  });

  it("stays idle for a company that did not enable it", async () => {
    const t = await setup({ deployHlg: { enabled: false } });
    t.fake.addIssue({ id: "1", key: "TMS-1", summary: "x", status: STATUSES.review });
    await t.harness.runJob(DEPLOY_HLG_JOB_KEY, { trigger: "manual" });
    expect(t.fake.requests.filter((r) => r.url.includes("/search/jql"))).toHaveLength(0);
  });
});

describe("jira-deploy-prod job", () => {
  async function setup(tools = fakeTools(), overrides: Record<string, unknown> = {}) {
    const repos = createRepos();
    const env = await createEnv(deployConfig(repos.clone, overrides), { exec: tools.exec, probe: tools.probe });
    filterByStatus(env.fake, STATUSES.testing);
    // release/1.0.1 is already published; release/1.0.2 is frozen with TMS-1.
    repos.branchFrom("master", "release/1.0.1", () => undefined);
    repos.branchFrom("master", "task-TMS-1", () => commitFile(repos.seed, "one.txt", "1\n", "TMS-1 work"));
    repos.branchFrom("master", "release/1.0.2", () => git(repos.seed, "merge", "-q", "--no-ff", "--no-edit", "-m", "Merge branch 'task-TMS-1' into release/1.0.2", "origin/task-TMS-1"));
    env.fake.addIssue({ id: "1", key: "TMS-1", summary: "released", status: STATUSES.testing });
    env.fake.addIssue({ id: "6", key: "TMS-6", summary: "not in the release", status: STATUSES.testing });
    return { ...repos, ...env, tools };
  }

  it("publishes the frozen release by fast-forward, deploys, validates and closes only the released tasks", async () => {
    const t = await setup();
    await t.harness.runJob(DEPLOY_PROD_JOB_KEY, { trigger: "manual" });
    expect(t.remoteTip("master")).toBe(t.remoteTip("release/1.0.2"));
    expect(t.tools.calls.ssh.map((a) => a.slice(-2))).toEqual([
      ["root@prod.example.invalid", "deploy --fetch"],
      ["root@prod.example.invalid", "deploy --run"],
    ]);
    expect(t.tools.calls.probes).toEqual(["https://prod.example.invalid/login"]);
    expect(t.fake.transitionsApplied).toEqual([{ issueId: "1", transitionId: "41" }]);
    expect(JSON.stringify(t.fake.postedComments("1")[0]!.body)).toContain("release/1.0.2");
    expect(t.fake.postedComments("6")).toHaveLength(0);
  });

  it("does nothing when every release is already in production", async () => {
    const t = await setup();
    git(t.seed, "push", "-q", "origin", "origin/release/1.0.2:refs/heads/master");
    await t.harness.runJob(DEPLOY_PROD_JOB_KEY, { trigger: "manual" });
    expect(t.tools.calls.ssh).toEqual([]);
    expect(t.fake.transitionsApplied).toEqual([]);
  });

  it("refuses a release that does not fast-forward production", async () => {
    const t = await setup();
    t.branchFrom("master", "hotfix", () => commitFile(t.seed, "hotfix.txt", "fix\n", "hotfix"));
    git(t.seed, "push", "-q", "origin", "hotfix:refs/heads/master");
    const master = t.remoteTip("master");
    await expect(t.harness.runJob(DEPLOY_PROD_JOB_KEY, { trigger: "manual" })).rejects.toThrow(/does not fast-forward master/);
    expect(t.remoteTip("master")).toBe(master);
    expect(t.tools.calls.ssh).toEqual([]);
    expect(t.fake.transitionsApplied).toEqual([]);
  });

  it("aborts without touching Jira when the SSH deploy fails", async () => {
    const t = await setup(fakeTools({ sshFails: true }));
    await expect(t.harness.runJob(DEPLOY_PROD_JOB_KEY, { trigger: "manual" })).rejects.toThrow(/ssh root@prod.example.invalid/);
    expect(t.tools.calls.ssh).toHaveLength(1);
    expect(t.fake.transitionsApplied).toEqual([]);
  });

  it("aborts without touching Jira when the validation URL answers wrong", async () => {
    const t = await setup(fakeTools({ probeStatus: 500 }));
    await expect(t.harness.runJob(DEPLOY_PROD_JOB_KEY, { trigger: "manual" })).rejects.toThrow(/answered 500/);
    expect(t.fake.transitionsApplied).toEqual([]);
  });
});
