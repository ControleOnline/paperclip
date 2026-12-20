import { isValidTimeZone, parseCron } from "./schedule.js";

/**
 * Deterministic deploy jobs (#233): no agent and no AI. Each company turns
 * them on in the connector settings; every value below is configurable.
 */

interface DeployCommon {
  enabled: boolean;
  /** 5-field cron expression evaluated in `timezone`. */
  schedule: string;
  timezone: string;
  /** Optional JQL that scopes the Jira search, e.g. `project = TMS`. */
  scopeJql: string;
  /** Jira status (name or ID) the job picks tasks from. */
  sourceStatus: string;
  /** Jira status (name or ID) the job moves each task to after success. */
  targetStatus: string;
  /** Local clone of the Git repository on the Paperclip host. */
  repoPath: string;
  remote: string;
  /** Task branch name; `{key}` is the Jira key (TMS-12), `{number}` its number (12). */
  branchPattern: string;
  /** Comment posted to each Jira task; placeholders: {date} {branch} {hash} {key} {release}. */
  commentTemplate: string;
  /** How long after a slot a late tick may still run it. */
  catchUpMinutes: number;
}

export type ComposerLockPolicy = "prefer-target-and-update" | "skip";

export interface DeployHlgConfig extends DeployCommon {
  targetBranch: string;
  /** Branches whose unmerged history a task branch must not carry (globs allowed). */
  forbiddenBaseBranches: string[];
  composerLockPolicy: ComposerLockPolicy;
  composerCommand: string;
}

export interface DeployProdConfig extends DeployCommon {
  /** Glob of the frozen release branches, e.g. `release/1.0.*`. */
  releasePattern: string;
  targetBranch: string;
  /** SSH destination for the post-deploy commands, e.g. `root@host`. Empty: none. */
  sshTarget: string;
  sshCommands: string[];
  /** URL checked after the deploy. Empty: no check. */
  validateUrl: string;
  validateStatuses: number[];
}

export interface DeployConfig {
  hlg: DeployHlgConfig;
  prod: DeployProdConfig;
  errors: string[];
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function list(value: unknown, fallback: string[]): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\n,]/) : null;
  if (!raw) return fallback;
  return raw.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean);
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function common(raw: Record<string, unknown>, defaults: { schedule: string; sourceStatus: string; targetStatus: string; comment: string }): DeployCommon {
  const catchUp = typeof raw.catchUpMinutes === "number" && Number.isFinite(raw.catchUpMinutes) ? Math.floor(raw.catchUpMinutes) : 30;
  return {
    enabled: raw.enabled === true,
    schedule: str(raw.schedule, defaults.schedule),
    timezone: str(raw.timezone, "America/Sao_Paulo"),
    scopeJql: str(raw.scopeJql),
    sourceStatus: str(raw.sourceStatus, defaults.sourceStatus),
    targetStatus: str(raw.targetStatus, defaults.targetStatus),
    repoPath: str(raw.repoPath),
    remote: str(raw.remote, "origin"),
    branchPattern: str(raw.branchPattern, "task-{key}"),
    commentTemplate: str(raw.commentTemplate, defaults.comment),
    catchUpMinutes: Math.min(720, Math.max(5, catchUp)),
  };
}

function validateCommon(name: string, c: DeployCommon, errors: string[]): void {
  if (!c.enabled) return;
  try {
    parseCron(c.schedule);
  } catch (error) {
    errors.push(`${name}.schedule: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isValidTimeZone(c.timezone)) errors.push(`${name}.timezone "${c.timezone}" is not a valid IANA time zone`);
  if (!c.repoPath) errors.push(`${name}.repoPath is required`);
  else if (!c.repoPath.startsWith("/")) errors.push(`${name}.repoPath must be an absolute path`);
  if (!/^[A-Za-z0-9._-]+$/.test(c.remote)) errors.push(`${name}.remote is not a valid remote name`);
  if (!c.branchPattern.includes("{key}") && !c.branchPattern.includes("{number}")) errors.push(`${name}.branchPattern must contain {key} or {number}`);
}

export function parseDeployConfig(input: Record<string, unknown>): DeployConfig {
  const errors: string[] = [];
  const hlgRaw = obj(input.deployHlg);
  const prodRaw = obj(input.deployProd);

  const hlg: DeployHlgConfig = {
    ...common(hlgRaw, {
      schedule: "0 12 * * *",
      sourceStatus: "Aprovado Dev",
      targetStatus: "Em Staging",
      comment: "Deploy HLG {date} — mesclada em {target} (merge {hash})",
    }),
    targetBranch: str(hlgRaw.targetBranch, "staging"),
    forbiddenBaseBranches: list(hlgRaw.forbiddenBaseBranches, ["dev", "master", "release/*"]),
    composerLockPolicy: hlgRaw.composerLockPolicy === "skip" ? "skip" : "prefer-target-and-update",
    composerCommand: str(hlgRaw.composerCommand, "composer"),
  };
  validateCommon("deployHlg", hlg, errors);

  const statuses = Array.isArray(prodRaw.validateStatuses)
    ? prodRaw.validateStatuses.map(Number).filter((n) => Number.isInteger(n) && n >= 100 && n < 600)
    : [];
  const prod: DeployProdConfig = {
    ...common(prodRaw, {
      schedule: "0 19 * * *",
      sourceStatus: "Aprovado Staging",
      targetStatus: "Concluído",
      comment: "Deploy PROD {date} — publicada {release} ({target} {hash})",
    }),
    releasePattern: str(prodRaw.releasePattern, "release/*"),
    targetBranch: str(prodRaw.targetBranch, "master"),
    sshTarget: str(prodRaw.sshTarget),
    sshCommands: list(prodRaw.sshCommands, []),
    validateUrl: str(prodRaw.validateUrl),
    validateStatuses: statuses.length > 0 ? statuses : [200, 302],
  };
  validateCommon("deployProd", prod, errors);
  if (prod.enabled) {
    if (prod.sshCommands.length > 0 && !prod.sshTarget) errors.push("deployProd.sshTarget is required when SSH commands are set");
    if (prod.sshTarget && !/^[A-Za-z0-9._@-]+$/.test(prod.sshTarget)) errors.push("deployProd.sshTarget must look like user@host");
    if (prod.validateUrl && !/^https?:\/\//.test(prod.validateUrl)) errors.push("deployProd.validateUrl must be an http(s) URL");
  }

  return { hlg, prod, errors };
}

/** Branch name of a Jira task from the configured pattern. */
export function branchFor(pattern: string, key: string): string {
  const number = key.includes("-") ? key.slice(key.lastIndexOf("-") + 1) : key;
  return pattern.replaceAll("{key}", key).replaceAll("{number}", number);
}

export function render(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? values[name]! : match));
}
