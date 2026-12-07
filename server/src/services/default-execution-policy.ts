import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companies, issues, projects } from "@paperclipai/db";
import type { IssueExecutionPolicy } from "@paperclipai/shared";
import { normalizeIssueExecutionPolicy } from "./issue-execution-policy.js";
import { unprocessable } from "../errors.js";

/**
 * ControleOnline fork (#37): a project, or else its company, can carry a
 * default execution policy (for example a review stage with the CTO). Every
 * new task that brings no policy of its own gets it, whatever creates it
 * (board, agent, plugin, routine). Saving a default also applies it to the
 * open tasks that have not started and have no policy.
 */

/** Tasks that have not started yet and may still take a default policy. */
export const NOT_STARTED_STATUSES = ["backlog", "todo"] as const;

/** A stored default, normalized; empty policies are stored as null. */
export function normalizeDefaultExecutionPolicy(input: unknown): IssueExecutionPolicy | null {
  return normalizeIssueExecutionPolicy(input ?? null);
}

/** A fresh copy for one task: stage and participant ids are new. */
export function instantiateDefaultExecutionPolicy(policy: unknown): IssueExecutionPolicy | null {
  if (!policy || typeof policy !== "object") return null;
  const source = policy as IssueExecutionPolicy;
  return normalizeIssueExecutionPolicy({
    ...source,
    stages: (source.stages ?? []).map(({ id: _stageId, participants, ...stage }) => ({
      ...stage,
      participants: (participants ?? []).map(({ id: _participantId, ...participant }) => participant),
    })),
  });
}

/** The policy a new task of this project (or of the company, without project) gets by default. */
export async function resolveDefaultExecutionPolicy(
  db: Pick<Db, "select">,
  companyId: string,
  projectId: string | null | undefined,
): Promise<IssueExecutionPolicy | null> {
  if (projectId) {
    const project = await db
      .select({ policy: projects.defaultExecutionPolicy })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
      .then((rows) => rows[0] ?? null);
    if (project?.policy) return instantiateDefaultExecutionPolicy(project.policy);
  }
  const company = await db
    .select({ policy: companies.defaultExecutionPolicy })
    .from(companies)
    .where(eq(companies.id, companyId))
    .then((rows) => rows[0] ?? null);
  return company?.policy ? instantiateDefaultExecutionPolicy(company.policy) : null;
}

/**
 * Applies the effective default to the open, not started tasks without a
 * policy: the tasks of one project, or every task of the company whose
 * project has no default of its own. Returns how many tasks changed.
 */
export async function applyDefaultExecutionPolicyToNotStartedIssues(
  db: Db,
  scope: { companyId: string; projectId?: string | null },
): Promise<number> {
  const candidates = await db
    .select({ id: issues.id, projectId: issues.projectId })
    .from(issues)
    .where(and(
      eq(issues.companyId, scope.companyId),
      ...(scope.projectId ? [eq(issues.projectId, scope.projectId)] : []),
      inArray(issues.status, [...NOT_STARTED_STATUSES]),
      isNull(issues.executionPolicy),
      isNull(issues.startedAt),
      isNull(issues.hiddenAt),
    ));
  let changed = 0;
  const byProject = new Map<string | null, IssueExecutionPolicy | null>();
  for (const candidate of candidates) {
    const key = candidate.projectId ?? null;
    if (!byProject.has(key)) byProject.set(key, await resolveDefaultExecutionPolicy(db, scope.companyId, key));
    if (!byProject.get(key)) continue;
    const policy = instantiateDefaultExecutionPolicy(byProject.get(key));
    const updated = await db
      .update(issues)
      .set({ executionPolicy: policy as unknown as Record<string, unknown>, updatedAt: new Date() })
      .where(and(eq(issues.id, candidate.id), isNull(issues.executionPolicy), isNull(issues.startedAt)))
      .returning({ id: issues.id });
    changed += updated.length;
  }
  return changed;
}

/**
 * Normalizes a default about to be saved and checks that every agent in it is
 * an active agent of the company.
 */
export async function prepareDefaultExecutionPolicy(
  db: Pick<Db, "select">,
  companyId: string,
  input: unknown,
): Promise<IssueExecutionPolicy | null> {
  const policy = normalizeDefaultExecutionPolicy(input);
  if (!policy) return null;
  const agentIds = [...new Set(policy.stages.flatMap((stage) =>
    stage.participants.flatMap((participant) => participant.type === "agent" && participant.agentId ? [participant.agentId] : [])))];
  if (agentIds.length > 0) {
    const found = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds), ne(agents.status, "terminated")));
    const known = new Set(found.map((row) => row.id));
    const missing = agentIds.filter((id) => !known.has(id));
    if (missing.length > 0) throw unprocessable("Default execution policy names agents outside this company", { agentIds: missing });
  }
  return policy;
}
