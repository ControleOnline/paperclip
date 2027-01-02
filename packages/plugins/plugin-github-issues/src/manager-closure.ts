import { normalizeName } from "./config.js";
import type { GitHubRawIssue } from "./github-client.js";

/**
 * paperclip#162 (agents-brain-community#369, #407): the final closure step.
 *
 * A delivery that is in production (agent:devops:production) and documented
 * (agent:technical-documenter:done) gets the agent:manager label, with no
 * wake and no task: a weekly orchestrator routine wakes the Manager once to
 * close every issue carrying it (token saving, agents-brain-community#407).
 * Once the Manager swaps agent:manager for agent:manager:finished or
 * agent:manager:improvement-suggested the issue is never marked again, so
 * there is no loop.
 *
 * Only closed issues are marked: a delivery closes at production (CON-1741),
 * and a parent that stays open for its sub-issues is marked once the last
 * one closes it (paperclip#723). No column is read or moved, so Backlog and
 * Blocked are never touched.
 */
export const PRODUCTION_LABEL = "agent:devops:production";
export const DOCUMENTED_LABEL = "agent:technical-documenter:done";
export const MANAGER_LABEL = "agent:manager";
export const MANAGER_CLOSURE_LABELS = [MANAGER_LABEL, "agent:manager:finished", "agent:manager:improvement-suggested"];

function labelNames(raw: Pick<GitHubRawIssue, "labels">): string[] {
  return (raw.labels ?? []).map((l) => normalizeName(typeof l === "string" ? l : l.name ?? ""));
}

/** True when the issue is ready for the Manager's weekly batch and not marked yet. */
export function needsManagerMark(raw: Pick<GitHubRawIssue, "state" | "labels" | "pull_request">): boolean {
  if (raw.pull_request || raw.state !== "closed") return false;
  const labels = labelNames(raw);
  if (!labels.includes(PRODUCTION_LABEL) || !labels.includes(DOCUMENTED_LABEL)) return false;
  return !MANAGER_CLOSURE_LABELS.some((label) => labels.includes(label));
}
