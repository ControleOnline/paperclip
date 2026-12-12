import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, aiSubscriptions } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { agentProviderLimitCooldown } from "../native-runtime/native-startup-retry.js";
import { parseObject } from "../../adapters/utils.js";
import { and, eq, isNotNull, max } from "drizzle-orm";
import {
  applyModelFallbackAfterFailure, hasNextModelOption, modelSwitchedSince, SHORT_LIMIT_MAX_MS,
} from "../model-fallback.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

export interface ProviderLimitWaitDependencies {
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
}

/** Holds new work while the agent's provider account is out of allowance. */
export function createProviderLimitWait(db: Db, deps: ProviderLimitWaitDependencies) {
  const {
    setRunStatusIfRunning, setWakeupStatus, appendRunEvent, scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote, finalizeAgentStatus,
  } = deps;

  /** Get the cutoff time for discarding evidence from merged subscriptions. */
  async function subscriptionMergedCutoffTime(companyId: string): Promise<Date | undefined> {
    try {
      const [result] = await db
        .select({ maxCreatedAt: max(aiSubscriptions.createdAt) })
        .from(aiSubscriptions)
        .where(and(eq(aiSubscriptions.companyId, companyId), isNotNull(aiSubscriptions.mergedIntoId)));
      return result?.maxCreatedAt ?? undefined;
    } catch (err) {
      // If we can't get the merge cutoff, continue without it.
      logger.debug({ err, companyId }, "could not determine subscription merge cutoff");
      return undefined;
    }
  }

  /**
   * An agent whose provider account recently reported an exhausted allowance
   * would fail new work the same way. Before any workspace or provider work,
   * hold the wake until the reported reset and retry it then. A manual run, a
   * recovering run, a conversation turn, and pool routing (which selects
   * another account) still start, so an operator can always test a repair.
   */
  async function deferRunForProviderLimit(
    run: HeartbeatRun,
    agent: Agent,
    options: { resumingAdmittedRun: boolean; conversation: boolean },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun || options.conversation) return false;
    if (run.invocationSource === "on_demand" && run.triggerDetail === "manual") return false;
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode === "router") return false;
    const now = new Date();
    const subscriptionCutoffAt = await subscriptionMergedCutoffTime(run.companyId);
    const cooldown = await agentProviderLimitCooldown(db, {
      companyId: run.companyId, agentId: run.agentId, runId: run.id, now, subscriptionCutoffAt,
    }).catch((err: unknown) => {
      // Missing evidence must not stop work; the provider still reports its own limit.
      logger.warn({ err, runId: run.id }, "provider limit evidence unavailable before dispatch");
      return null;
    });
    if (!cooldown) return false;
    // ControleOnline fork (#5): the limit belonged to the model the agent used
    // then. An agent that moved to another model option since must not wait.
    if (await modelChangedSinceLimit(agent, cooldown.sourceRunId)) return false;
    const resetAt = cooldown.resetAt.toISOString();
    // #97: an agent with a model option left does not wait out a long limit.
    // It moves to that option now and this work starts again on it.
    const switched = cooldown.resetAt.getTime() - now.getTime() > SHORT_LIMIT_MAX_MS && hasNextModelOption(agent, now)
      ? await applyModelFallbackAfterFailure(db, {
        agent, runId: run.id, errorCode: "provider_quota", errorFamily: "provider_quota",
        errorMessage: `The provider usage limit (${cooldown.category}) is expected to reset at ${resetAt}`,
        longLimit: true, now,
      }).catch((err: unknown) => {
        logger.warn({ err, runId: run.id }, "failed to move the agent to its next model option");
        return null;
      })
      : null;
    const retryAt = switched ? new Date(now.getTime() + 1000) : cooldown.resetAt;
    const message = switched
      ? `The provider usage limit for this agent is expected to reset at ${resetAt}; the agent moved to ${switched.label} and Paperclip starts this work on it.`
      : `The provider usage limit for this agent is expected to reset at ${resetAt}${
        cooldown.resetReported ? "" : " (no reset time was reported, so Paperclip waits one hour)"
      }. Paperclip will start this work then.`;
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      error: message, errorCode: "provider_limit_wait", finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: {
          resetAt, resetReported: cooldown.resetReported, category: cooldown.category,
          sourceRunId: cooldown.sourceRunId, actionUrl: `/agents/${agent.id}/runtime`,
        },
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: "Waiting for the agent's provider usage limit to reset", recordedAt: now.toISOString(),
        },
        retryAt: retryAt.toISOString(),
        ...(switched ? { modelFallback: { to: switched.label } } : {}),
      },
    });
    if (!cancelled.updated) return true;
    const deferred = cancelled.run ?? run;
    // The cancellation is committed. From here the wake must either gain its
    // retry or release its task lock; diagnostics never decide that.
    let scheduled = false;
    try {
      // Scheduling is idempotent per source run, so one more attempt is safe.
      for (let attempt = 1; attempt <= 2 && !scheduled; attempt += 1) {
        try {
          // Each wait is one retry at the reset, even a weekly limit's (#88).
          const retry = await scheduleBoundedRetryForRun(deferred, agent, {
            now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: "provider_limit_retry",
            maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1,
            delayMs: Math.max(1000, retryAt.getTime() - now.getTime() + 1000),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the provider limit retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: scheduled && switched
          ? `Moved to ${switched.label} instead of waiting for the provider usage limit to reset at ${resetAt}`
          : scheduled
          ? `Waiting for the provider usage limit to reset at ${resetAt} before starting work`
          : `The provider usage limit resets at ${resetAt}; this wake could not schedule its retry and released the task`,
        payload: { resetAt, resetReported: cooldown.resetReported, category: cooldown.category, sourceRunId: cooldown.sourceRunId, retryScheduled: scheduled },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the provider limit wait"));
      await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: message })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to settle the provider limit wakeup"));
    } finally {
      try {
        if (!scheduled) await releaseIssueExecutionAndPromote(deferred);
      } finally {
        await finalizeAgentStatus(run.agentId, "cancelled");
      }
    }
    return true;
  }

  async function modelChangedSinceLimit(agent: Agent, sourceRunId: string | null | undefined): Promise<boolean> {
    if (!sourceRunId) return false;
    const [source] = await db
      .select({
        finishedAt: heartbeatRuns.finishedAt, updatedAt: heartbeatRuns.updatedAt,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, agent.companyId)))
      .limit(1);
    if (!source) return false;
    // #156: an operator who moves the agent to another adapter (for example
    // from a Gemini option back to Claude) leaves no fallback state, but the
    // limit belonged to the adapter the source run used.
    if (limitBelongsToOtherModel(agent, source)) return true;
    if (!parseObject(agent.runtimeConfig).modelFallbackState) return false;
    const observedAt = source.finishedAt ?? source.updatedAt;
    return Boolean(observedAt && modelSwitchedSince(agent, observedAt));
  }

  return { deferRunForProviderLimit };
}

/**
 * True when the run that reported the limit was dispatched to an adapter other
 * than the one the agent is configured with now. Model names are not compared:
 * providers report resolved names that differ from configured aliases, and a
 * real limit must still hold. An unknown adapter never counts as a change.
 */
export function limitBelongsToOtherModel(
  agent: Pick<Agent, "adapterType">,
  source: { runnerProfileJson: unknown },
): boolean {
  const sourceAdapter = text(parseObject(parseObject(source.runnerProfileJson).adapterDispatch).adapterType);
  return Boolean(sourceAdapter && agent.adapterType && sourceAdapter !== agent.adapterType);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
