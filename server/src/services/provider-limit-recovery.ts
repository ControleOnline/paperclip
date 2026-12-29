import { and, desc, eq, inArray } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import type { Agent } from "@paperclipai/shared";
import { classifyProviderLimitFailure } from "./provider-limit-failure.js";
import { readModelFallbackPolicy } from "./model-fallback.js";
import { logActivity } from "./activity-log.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "./delivery-work-notifications.js";
import { failureSupersededByAdapterChange } from "./adapter-changed-startup.js";

/**
 * ControleOnline fork (#43): an agent that a provider quota or rate limit put
 * in `error` (before #15, or through a path #15 does not cover) stays there
 * until someone resumes it. This sweep returns it to `idle` once the limit has
 * passed: the provider's stated reset, else the model fallback restore time
 * (`modelFallback.restoreAfterMinutes`), else the default quota wait.
 * agents-brain-community#532: an agent whose last failed run is superseded by
 * an adapter change (refused because the model fallback switched the adapter
 * during its startup, or failed on the adapter the fallback replaced) goes
 * back to `idle` right away, and that run's task is woken on the current
 * adapter. Other errors are left alone.
 */
export interface RecoveredAgent {
  agentId: string; companyId: string; name: string;
  kind: "rate_limit" | "quota" | "adapter_changed";
  /** adapter_changed: the task of the superseded run, to wake on the current adapter. */
  issueId?: string | null;
  previousRunId?: string;
}

export async function recoverAgentsFromProviderLimitErrors(
  db: Db,
  now = new Date(),
  options: {
    /** Receives the reset time of each ready agent whose limit has not passed yet. */
    onWaiting?: (retryAt: Date) => void;
  } = {},
): Promise<RecoveredAgent[]> {
  const rows = await db.select().from(agents).where(eq(agents.status, "error"));
  const recovered: RecoveredAgent[] = [];
  for (const agent of rows) {
    const restoreAfterMinutes = readModelFallbackPolicy(agent as unknown as Pick<Agent, "runtimeConfig">)?.restoreAfterMinutes;
    const fallbackWaitMs = typeof restoreAfterMinutes === "number" ? restoreAfterMinutes * 60_000 : null;
    // The error reason can be a generic exit message (#67); the failed run
    // that put the agent in error then names the quota.
    const [lastFailed] = await db.select({ id: heartbeatRuns.id, error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode,
      runnerProfileJson: heartbeatRuns.runnerProfileJson, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id),
        inArray(heartbeatRuns.status, ["failed", "timed_out"])))
      .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    const limit = classifyProviderLimitFailure({ errorMessage: agent.errorReason, now: agent.updatedAt, fallbackWaitMs })
      ?? (lastFailed ? classifyProviderLimitFailure({ errorMessage: lastFailed.error, errorCode: lastFailed.errorCode,
        now: agent.updatedAt, fallbackWaitMs }) : null);
    if (!limit && lastFailed && failureSupersededByAdapterChange(lastFailed, agent.adapterType)) {
      const failedIssueId = lastFailed.contextSnapshot?.issueId;
      const issueId = typeof failedIssueId === "string" && failedIssueId ? failedIssueId : null;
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
        action: "agent.recovered_from_adapter_change",
        entityType: "agent",
        entityId: agent.id,
        details: { runId: lastFailed.id, adapterType: agent.adapterType, issueId, resumedAt: now.toISOString() },
      });
      recovered.push({ agentId: agent.id, companyId: agent.companyId, name: agent.name, kind: "adapter_changed",
        issueId, previousRunId: lastFailed.id });
      continue;
    }
    if (!limit) continue;
    if (limit.retryAt.getTime() > now.getTime()) {
      if (agent.lifecycleState === "ready") options.onWaiting?.(limit.retryAt);
      continue;
    }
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

/**
 * Registers the recovery with the server's maintenance scheduler: one pass at
 * startup, then a pass at the earliest provider reset among the agents still
 * waiting. With none waiting there is no deadline, so an idle instance issues
 * no queries. An agent settling in `error` wakes the queue (agent-status.ts),
 * as does a lifecycle change that can make a waiting agent recoverable.
 */
export function registerProviderLimitRecoveryWork(
  db: Db,
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  input: { canRun: () => boolean; onRecovered: (recovered: RecoveredAgent[]) => Promise<void> },
) {
  let nextRetryAt: number | null = null;
  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.providerLimitRecovery, {
    canRun: input.canRun,
    retryMs: 30_000,
    run: async (signal) => {
      if (signal.aborted) return;
      let earliest: number | null = null;
      const recovered = await recoverAgentsFromProviderLimitErrors(db, new Date(), {
        onWaiting: (retryAt) => { earliest = earliest === null ? retryAt.getTime() : Math.min(earliest, retryAt.getTime()); },
      });
      nextRetryAt = earliest;
      if (recovered.length > 0) await input.onRecovered(recovered);
    },
    next: async () => nextRetryAt,
  });
  let unsubscribe = () => {};
  // Lightweight test doubles have no database work lifecycle to subscribe to.
  try { unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.agentLifecycle, () => worker.wake()); } catch { /* no signals */ }
  return {
    ...worker,
    stop: async () => {
      unsubscribe();
      await worker.stop();
    },
  };
}
