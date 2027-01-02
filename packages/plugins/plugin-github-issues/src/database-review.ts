import { createHash } from "node:crypto";
import { mergedPrRefs, type MergedPrRef } from "./merged-pr-refs.js";

/**
 * DBA gate (ControleOnline/paperclip#416, agents-brain-community#717).
 *
 * Owner's rule (2026-12-31): every change that touches the database goes
 * through the DBA, between the Developer and QA. A task without a database
 * change never sees this stage, so the gate is conditional: it exists only
 * once one of the DBA labels is on the issue. The labels come from the code
 * itself (the files of the pull request), never from someone remembering.
 */
export const DATABASE_STAGE_LABEL = "agent:dba";
export const DATABASE_ACCEPTED_LABEL = "agent:dba:accepted";
export const DATABASE_REJECTED_LABEL = "agent:dba:rejected";

const LATER_STAGES = new Set(["agent:qa", "agent:security", "agent:devops"]);

/** Bare stage labels (agent:<role>) that come before the DBA or outrank it. */
function hasEarlierStage(labels: readonly string[]): boolean {
  return labels.some((l) => /^agent:[^:]+$/.test(l) && l !== DATABASE_STAGE_LABEL && !LATER_STAGES.has(l));
}

/** The DBA still owes a decision, or the last one was a refusal. */
export function databaseReviewPending(labels: readonly string[]): boolean {
  return labels.includes(DATABASE_STAGE_LABEL) || labels.includes(DATABASE_REJECTED_LABEL);
}

/**
 * The labels as the router must read them while a DBA review is due:
 * - an earlier stage (Developer, Design/UX) or a higher one (CTO, SysAdmin) is
 *   live: agent:dba only waits for it;
 * - otherwise QA, Security and DevOps wait for the DBA.
 * A refused change handed straight to QA goes to the DBA again. Labels are
 * expected normalized (lower case).
 */
export function databaseStageView(labels: readonly string[]): string[] {
  const list = [...labels];
  if (!databaseReviewPending(list)) return list;
  if (hasEarlierStage(list)) return list.filter((l) => l !== DATABASE_STAGE_LABEL);
  if (!list.includes(DATABASE_STAGE_LABEL) && !list.some((l) => LATER_STAGES.has(l))) return list;
  const kept = list.filter((l) => !LATER_STAGES.has(l) && l !== DATABASE_REJECTED_LABEL);
  return kept.includes(DATABASE_STAGE_LABEL) ? kept : [...kept, DATABASE_STAGE_LABEL];
}

/** Later stage labels that leave the issue when the DBA takes it. */
export function stagesAfterDatabase(labels: readonly string[]): string[] {
  return hasEarlierStage(labels) ? [] : labels.filter((l) => LATER_STAGES.has(l));
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

export interface PullRequestFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  sha?: string | null;
  /** Unified diff; GitHub leaves it out of large files. */
  patch?: string;
}

export interface DatabaseReviewConfig {
  enabled: boolean;
  /** "owner/repo" globs whose pull requests are read. */
  repositories: string[];
}

export const DATABASE_REVIEW_DEFAULTS: DatabaseReviewConfig = { enabled: true, repositories: ["*/api-*"] };

export function parseDatabaseReview(value: unknown): DatabaseReviewConfig {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const repositories = Array.isArray(raw.repositories)
    ? raw.repositories.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim().toLowerCase())
    : DATABASE_REVIEW_DEFAULTS.repositories;
  return { enabled: typeof raw.enabled === "boolean" ? raw.enabled : DATABASE_REVIEW_DEFAULTS.enabled, repositories };
}

const IGNORED_PATH = /(^|\/)(tests?|docs?|vendor|node_modules)\//i;
const MIGRATION_PATH = /(^|\/)migrations\/.*\.(php|sql)$/i;
const ENTITY_PATH = /(^|\/)entity\/.*\.php$/i;
const DDL = String.raw`\b(?:CREATE|ALTER|DROP|RENAME|TRUNCATE)\s+(?:OR\s+REPLACE\s+|TEMPORARY\s+|UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)*(?:TABLE|INDEX|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT|DATABASE|SCHEMA)\b`;
const DDL_SQL = new RegExp(DDL, "i");
// In code the statement is upper case; lower case is prose in a comment.
const DDL_CODE = new RegExp(DDL);
const MAPPING = /#\[\s*(?:ORM\\|(?:Table|Entity|Column|Index|UniqueConstraint|Id|GeneratedValue|JoinColumn|InverseJoinColumn|JoinTable|ManyToOne|OneToMany|ManyToMany|OneToOne|InheritanceType|DiscriminatorColumn|DiscriminatorMap|MappedSuperclass|Embeddable|Embedded)\b)|@ORM\\/;

/** Added and removed lines of a patch. */
function changedLines(patch: string): string[] {
  return patch.split("\n").filter((l) => /^[+-]/.test(l)).map((l) => l.slice(1));
}

/** A changed line that is a Doctrine mapping attribute, or sits inside a multi-line one. */
function changesMapping(patch: string): boolean {
  let inside = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inside = false;
      continue;
    }
    const text = line.slice(1);
    const opens = MAPPING.test(text);
    if ((opens || inside) && /^[+-]/.test(line)) return true;
    if (opens) inside = !/\]\s*(\/\/.*)?$/.test(text) && !text.includes("@ORM");
    else if (inside && /\)\s*\]/.test(text)) inside = false;
  }
  return false;
}

/** The files of a pull request that change the database: migration, ORM mapping or structure SQL. */
export function databaseFiles(files: readonly PullRequestFile[]): PullRequestFile[] {
  return files.filter((file) => {
    const path = file.filename;
    if (IGNORED_PATH.test(path)) return false;
    if (MIGRATION_PATH.test(path)) return true;
    const moved = file.status === "renamed" && !file.patch;
    if (ENTITY_PATH.test(path)) {
      // No patch on a changed entity = too large to show: assume mapping (fail-safe).
      if (!file.patch) return !moved;
      if (changesMapping(file.patch)) return true;
    }
    if (!/\.(php|sql|sh)$/i.test(path)) return false;
    if (!file.patch) return /\.sql$/i.test(path) && !moved;
    const ddl = /\.sql$/i.test(path) ? DDL_SQL : DDL_CODE;
    return changedLines(file.patch).some((l) => ddl.test(l));
  });
}

/** Identity of the database part of a pull request: changes only when one of those files changes. */
export function databaseFingerprint(files: readonly PullRequestFile[]): string {
  const parts = files.map((f) => `${f.filename}:${f.status ?? ""}:${f.sha ?? ""}`).sort();
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/**
 * Issues a pull request belongs to. Same references as mergedPrRefs, plus the
 * short "repo#12" the modules use ("feat: x (app-community#2492)"). Without any
 * reference, the task-<n> branch names an issue of the same repository.
 */
export function pullRequestIssues(text: string, headRef: string, repository: string, owner: string): MergedPrRef[] {
  const qualified = text.replace(/(^|[\s(:])([\w.-]+)#(\d+)/g, (_all, before: string, repo: string, number: string) => `${before}${owner}/${repo}#${number}`);
  const refs = mergedPrRefs(qualified, repository, owner);
  if (refs.length > 0) return refs;
  const branch = /^task-(\d+)$/i.exec(headRef);
  return branch ? [{ repository, number: Number(branch[1]) }] : [];
}

/** Release and alignment branches repeat changes already reviewed in their own task. */
export function isReleaseBranch(headRef: string): boolean {
  return /^(rc|release|automation)\//i.test(headRef) || /^(dev|staging|master|main)$/i.test(headRef);
}

// ---------------------------------------------------------------------------
// Decision for one (pull request, issue) pair
// ---------------------------------------------------------------------------

/** What the connector remembers of a pull request with a database change. */
export interface DatabaseReviewRecord {
  fingerprint: string;
  /** The DBA already accepted this fingerprint. */
  accepted: boolean;
}

export type DatabaseReviewStep =
  | { action: "none"; record: DatabaseReviewRecord }
  | { action: "request" | "again"; record: DatabaseReviewRecord };

/**
 * - no DBA label: ask for the review;
 * - pending or refused: wait, and remember the pull request was there;
 * - accepted: the first time, remember what was accepted (the DBA's own fixes
 *   included). A later change of the database files, or a pull request that did
 *   not exist at the review, asks again.
 */
export function databaseReviewStep(labels: readonly string[], fingerprint: string, known: DatabaseReviewRecord | undefined): DatabaseReviewStep {
  const waiting: DatabaseReviewRecord = { fingerprint, accepted: false };
  if (databaseReviewPending(labels)) return { action: "none", record: waiting };
  if (!labels.includes(DATABASE_ACCEPTED_LABEL)) return { action: "request", record: waiting };
  if (!known || (known.accepted && known.fingerprint !== fingerprint)) return { action: "again", record: waiting };
  return { action: "none", record: { fingerprint, accepted: true } };
}
