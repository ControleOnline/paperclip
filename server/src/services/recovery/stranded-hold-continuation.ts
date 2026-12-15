import { continuesAutomatically } from "../continuation-cause.js";

export const STRANDED_CONTINUATION_MAX_AGE_MS = 24 * 60 * 60_000;
/**
 * ControleOnline fork (#211): a hold whose run the control plane itself stopped
 * (an agent lifecycle stop, a pause, a lost controller lease) waits for the
 * agent, not for a person. It continues within the stale-block window, which
 * matches the invariant's STALE_BLOCK_MS, once the agent can take work again.
 */
export const STRANDED_SYSTEM_CANCEL_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const STRANDED_KIND = "stranded_assigned_issue";

/** Cancellation codes the control plane writes for a run it stopped itself. */
const SYSTEM_CANCEL_CODES = new Set(["cancelled", "agent_paused"]);
/** Sources that stop a run for the agent's state, never for a person's verdict on the task. */
const SYSTEM_CANCEL_SOURCES = new Set(["control_plane", "controller_lease"]);

export type StrandedHoldRunCancellation = {
  source?: unknown;
  initiator?: { type?: unknown } | null;
} | null;

export type StrandedHoldRun = {
  agentId: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  finishedAt: Date | null;
  executionRecovery: { kind?: unknown; providerWorkStarted?: unknown } | null;
  retryOfRunId?: string | null;
  scheduledRetryReason?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
  runnerProfileJson?: unknown;
  cancellation?: StrandedHoldRunCancellation;
};

export function strandedHoldContinuesAutomatically(
  hold: { kind: string; ownerType: string },
  run: StrandedHoldRun | null,
  assigneeAgentId: string | null,
  now: Date,
): boolean {
  if (hold.kind !== STRANDED_KIND || hold.ownerType !== "board") return false;
  if (!run || !assigneeAgentId || !run.finishedAt) return false;
  const age = now.getTime() - run.finishedAt.getTime();
  // The task may have been routed to another agent after the stop; that agent
  // never ran it, so the stop says nothing about its own availability.
  if (strandedRunStoppedBySystem(run)) return age <= STRANDED_SYSTEM_CANCEL_MAX_AGE_MS;
  if (run.agentId !== assigneeAgentId) return false;
  if (age > STRANDED_CONTINUATION_MAX_AGE_MS) return false;
  return strandedRunCauseIsTemporary(run);
}

/**
 * True for a run the control plane cancelled on its own (initiator `system`):
 * an agent lifecycle stop, the cancellation that follows an agent pause, or a
 * lost legacy controller lease. A person's cancel records a user initiator or
 * an operator code and stays a person's decision.
 */
export function strandedRunStoppedBySystem(run: Pick<StrandedHoldRun, "status" | "errorCode" | "cancellation">): boolean {
  if (run.status !== "cancelled" || !run.errorCode || !SYSTEM_CANCEL_CODES.has(run.errorCode)) return false;
  const cancellation = run.cancellation;
  if (!cancellation || typeof cancellation !== "object") return false;
  return cancellation.initiator?.type === "system"
    && typeof cancellation.source === "string" && SYSTEM_CANCEL_SOURCES.has(cancellation.source);
}

export function strandedRunCauseIsTemporary(
  run: Pick<StrandedHoldRun, "status" | "errorCode" | "error" | "executionRecovery" | "retryOfRunId" | "scheduledRetryReason"
    | "contextSnapshot" | "runnerProfileJson">,
): boolean {
  return continuesAutomatically({ status: run.status, errorCode: run.errorCode, error: run.error,
    retryOfRunId: run.retryOfRunId ?? null, scheduledRetryReason: run.scheduledRetryReason ?? null,
    contextSnapshot: run.contextSnapshot ?? null, runnerProfileJson: run.runnerProfileJson,
    resultJson: { executionRecovery: run.executionRecovery } });
}
