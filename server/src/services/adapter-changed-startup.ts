import type { heartbeatRuns } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";
import { claimedAdapterType } from "./conversation-continuation.js";

/**
 * ControleOnline fork (agents-brain-community#532): a model fallback can switch
 * an agent's adapter while one of its runs is still starting. That run claimed
 * the previous adapter and must not execute under the new one, but it is not
 * an agent failure: the run is cancelled (the agent stays idle) and its task is
 * woken once more, so the next run starts with the current adapter.
 */
export const ADAPTER_CHANGED_DURING_STARTUP_MESSAGE =
  "Agent adapter changed during startup; start a new turn with the updated agent.";
export const ADAPTER_CHANGED_DURING_STARTUP_CODE = "adapter_changed_during_startup";
export const ADAPTER_CHANGED_RETRY_REASON = "adapter_changed_retry";

export class AdapterChangedDuringStartupError extends Error {
  readonly code = ADAPTER_CHANGED_DURING_STARTUP_CODE;
  constructor(readonly claimedAdapter: string, readonly currentAdapter: string) {
    super(ADAPTER_CHANGED_DURING_STARTUP_MESSAGE);
    this.name = "AdapterChangedDuringStartupError";
  }
}

type RunForRetry = Pick<typeof heartbeatRuns.$inferSelect, "id" | "contextSnapshot">;

/** The single wake that restarts the task with the current adapter, or null
 * when the run has no task or already was that retry (one retry per chain). */
export function adapterChangedRetryWake(run: RunForRetry, adapter: { claimed: string; current: string }) {
  const context = parseObject(run.contextSnapshot);
  const issueId = typeof context.issueId === "string" && context.issueId ? context.issueId : null;
  if (!issueId || context.wakeReason === ADAPTER_CHANGED_RETRY_REASON) return null;
  return {
    source: "automation" as const,
    triggerDetail: "system" as const,
    reason: ADAPTER_CHANGED_RETRY_REASON,
    payload: { issueId, previousRunId: run.id, previousAdapter: adapter.claimed, adapter: adapter.current },
    idempotencyKey: `${ADAPTER_CHANGED_RETRY_REASON}:${run.id}`,
    requestedByActorType: "system" as const,
    contextSnapshot: { issueId, taskKey: issueId, wakeReason: ADAPTER_CHANGED_RETRY_REASON, forceFreshSession: true },
  };
}

type FailedRun = Pick<typeof heartbeatRuns.$inferSelect, "error" | "runnerProfileJson">;

/**
 * True when the agent's last failed run no longer says anything about its
 * current adapter: the run was refused because the adapter changed during its
 * startup, or it failed on an adapter the model fallback has since replaced.
 * A failure of the current adapter is a real error and is left alone.
 */
export function failureSupersededByAdapterChange(run: FailedRun, currentAdapterType: string) {
  if (typeof run.error === "string" && run.error.startsWith("Agent adapter changed during startup")) return true;
  const claimed = claimedAdapterType(run);
  return Boolean(claimed && claimed !== currentAdapterType);
}
