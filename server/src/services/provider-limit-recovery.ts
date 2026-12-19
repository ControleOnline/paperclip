import { and, desc, eq, inArray } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import type { Agent } from "@paperclipai/shared";
import { classifyProviderLimitFailure } from "./provider-limit-failure.js";
import { readModelFallbackPolicy } from "./model-fallback.js";
import { logActivity } from "./activity-log.js";

/**
 * ControleOnline fork (#43): an agent that a provider quota or rate limit put
 * in `error` (before #15, or through a path #15 does not cover) stays there
 * until someone resumes it. This sweep returns it to `idle` once the limit has
 * passed: the provider's stated reset, else the model fallback restore time
 * (`modelFallback.restoreAfterMinutes`), else the default quota wait. Other
 * errors are left alone.
 */
export interface RecoveredAgent { agentId: string; companyId: string; name: string; kind: "rate_limit" | "quota" }

export async function recoverAgentsFromProviderLimitErrors(db: Db, now = new Date()): Promise<RecoveredAgent[]> {
  const rows = await db.select().from(agents).where(eq(agents.status, "error"));
  const recovered: RecoveredAgent[] = [];
  for (const agent of rows) {
    const restoreAfterMinutes = readModelFallbackPolicy(agent as unknown as Pick<Agent, "runtimeConfig">)?.restoreAfterMinutes;
    const fallbackWaitMs = typeof restoreAfterMinutes === "number" ? restoreAfterMinutes * 60_000 : null;
    // The error reason can be a generic exit message (#67); the failed run
    // that put the agent in error then names the quota.
    const [lastFailed] = await db.select({ error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id),
        inArray(heartbeatRuns.status, ["failed", "timed_out"])))
      .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    const limit = classifyProviderLimitFailure({ errorMessage: agent.errorReason, now: agent.updatedAt, fallbackWaitMs })
      ?? (lastFailed ? classifyProviderLimitFailure({ errorMessage: lastFailed.error, errorCode: lastFailed.errorCode,
        now: agent.updatedAt, fallbackWaitMs }) : null);
    if (!limit || limit.retryAt.getTime() > now.getTime()) continue;
    const updated = await db
      .update(agents)
      .set({ status: "idle", errorReason: null, updatedAt: now })
      .where(and(eq(agents.id, agent.id), eq(agents.lifecycleState, "ready"), eq(agents.status, "error"), eq(agents.updatedAt, agent.updatedAt)))
      .returning({ id: agents.id });
    if (updated.length === 0) continue;
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "system",
      actorId: "provider-limit-recovery",
      action: "agent.recovered_from_provider_limit",
      entityType: "agent",
      entityId: agent.id,
      details: { kind: limit.kind, limitSince: agent.updatedAt.toISOString(), resumedAt: now.toISOString() },
    });
    recovered.push({ agentId: agent.id, companyId: agent.companyId, name: agent.name, kind: limit.kind });
  }
  return recovered;
}
