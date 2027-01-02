import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { JiraClient } from "../jira-client.js";
import { render, type DeployConfig, type DeployHlgConfig, type DeployProdConfig } from "./config.js";
import { Git, type ExecFn } from "./exec.js";
import { runHlgGit } from "./hlg.js";
import { commentAndTransition, findTransition, tasksInStatus, type DeployTask } from "./jira-ops.js";
import { frozenRelease, publishRelease, runPostDeploy, taskInRelease, validateDeploy, type ProbeFn } from "./prod.js";
import { latestSlot, parseCron } from "./schedule.js";

export type DeployKind = "hlg" | "prod";

const STATE_NAMESPACE = "jira-deploy";

export interface DeployRunReport {
  kind: DeployKind;
  ran: boolean;
  reason?: string;
  transitioned: string[];
  skipped: Array<{ key: string; reason: string }>;
  pushedHash?: string | null;
  release?: string | null;
}

export interface DeployDeps {
  ctx: PluginContext;
  companyId: string;
  client: JiraClient;
  exec: ExecFn;
  probe: ProbeFn;
  now: Date;
}

function slotKey(companyId: string, kind: DeployKind) {
  return { scopeKind: "company" as const, scopeId: companyId, namespace: STATE_NAMESPACE, stateKey: `last-slot:${kind}` };
}

/**
 * The slot to run now, or null. A slot runs once: it is recorded before the
 * run starts, so a failed deploy is not retried by the next tick (the failure
 * shows in the job run history and a person decides).
 */
export async function claimSlot(ctx: PluginContext, companyId: string, kind: DeployKind, job: DeployHlgConfig | DeployProdConfig, now: Date): Promise<string | null> {
  const slot = latestSlot(parseCron(job.schedule), job.timezone, now, job.catchUpMinutes);
  if (!slot) return null;
  const iso = slot.toISOString();
  const last = await ctx.state.get(slotKey(companyId, kind));
  if (typeof last === "string" && last >= iso) return null;
  await ctx.state.set(slotKey(companyId, kind), iso);
  return iso;
}

function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(now);
}

/**
 * Deploy HLG: merge every task in the source status into the target branch,
 * push once, then comment and transition only the merged tasks.
 */
export async function runDeployHlg(deps: DeployDeps, job: DeployHlgConfig): Promise<DeployRunReport> {
  const report: DeployRunReport = { kind: "hlg", ran: true, transitioned: [], skipped: [] };
  const candidates = await tasksInStatus(deps.client, job.sourceStatus, job.scopeJql);
  if (candidates.length === 0) return { ...report, reason: `no task in "${job.sourceStatus}"`, pushedHash: null };
  // A task Jira cannot move to the target status is not merged at all.
  const tasks: DeployTask[] = [];
  for (const task of candidates) {
    try {
      await findTransition(deps.client, task, job.targetStatus);
      tasks.push(task);
    } catch (error) {
      report.skipped.push({ key: task.key, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  if (tasks.length === 0) return { ...report, pushedHash: null };
  const date = localDate(deps.now, job.timezone);
  const result = await runHlgGit(deps.exec, job, tasks, date);
  report.pushedHash = result.pushedHash;
  for (const o of result.outcomes) if (o.status === "skipped") report.skipped.push({ key: o.key, reason: o.reason ?? "skipped" });
  if (!result.pushedHash) return report;
  const errors: string[] = [];
  for (const o of result.outcomes.filter((x) => x.status === "merged")) {
    const task = tasks.find((t) => t.key === o.key)!;
    const comment = render(job.commentTemplate, { date, branch: o.branch, target: job.targetBranch, hash: (o.mergeHash ?? "").slice(0, 10), key: o.key, release: "" });
    try {
      await commentAndTransition(deps.client, task, comment, job.targetStatus);
      report.transitioned.push(o.key);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length > 0) throw new Error(`deploy HLG pushed ${result.pushedHash.slice(0, 10)} but Jira write-back failed: ${errors.join("; ")}`);
  return report;
}

/**
 * Deploy PROD: publish the frozen release by fast-forward, run the
 * post-deploy commands, validate, then close the tasks the release carries.
 */
export async function runDeployProd(deps: DeployDeps, job: DeployProdConfig): Promise<DeployRunReport> {
  const report: DeployRunReport = { kind: "prod", ran: true, transitioned: [], skipped: [] };
  const git = new Git(deps.exec, job.repoPath);
  await git.run(["fetch", "--prune", job.remote]);
  if (!(await git.resolve(`${job.remote}/${job.targetBranch}`))) throw new Error(`target branch ${job.remote}/${job.targetBranch} does not exist`);
  const release = await frozenRelease(git, job);
  if (!release) return { ...report, reason: `no frozen release matching ${job.releasePattern} ahead of ${job.targetBranch}`, release: null };
  report.release = release.name;
  await publishRelease(git, job, release);
  report.pushedHash = release.hash;
  await runPostDeploy(deps.exec, job);
  await validateDeploy(deps.probe, job);

  const date = localDate(deps.now, job.timezone);
  const tasks = await tasksInStatus(deps.client, job.sourceStatus, job.scopeJql);
  const errors: string[] = [];
  for (const task of tasks) {
    if (!(await taskInRelease(git, job, task, release.hash))) {
      report.skipped.push({ key: task.key, reason: `not in ${release.name}` });
      continue;
    }
    const comment = render(job.commentTemplate, { date, release: release.name, target: job.targetBranch, hash: release.hash.slice(0, 10), key: task.key, branch: "" });
    try {
      await commentAndTransition(deps.client, task, comment, job.targetStatus);
      report.transitioned.push(task.key);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length > 0) throw new Error(`deploy PROD published ${release.name} but Jira write-back failed: ${errors.join("; ")}`);
  return report;
}

export function jobConfig(config: DeployConfig, kind: DeployKind): DeployHlgConfig | DeployProdConfig {
  return kind === "hlg" ? config.hlg : config.prod;
}
