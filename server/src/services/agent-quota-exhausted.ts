import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import type { ProviderLimitFailure } from "./provider-limit-failure.js";

export const AGENT_QUOTA_EXHAUSTED_ACTION = "agent.quota_exhausted";

/**
 * ControleOnline fork (#106): a run that fails because the provider account is
 * out of allowance leaves the agent idle until the reset. Record that as its
 * own activity so triage can tell a quota stop from an ordinary idle agent and
 * see when work resumes. It is not an ownership invariant, so it does not use
 * `recovery.invariant_violation`.
 */
export function agentQuotaExhaustedDetails(input: {
  adapterType: string;
  limit: ProviderLimitFailure;
}): Record<string, unknown> {
  return {
    adapterType: input.adapterType,
    kind: input.limit.kind,
    // The reset is only an estimate when the provider did not report it.
    resetAt: input.limit.reported ? input.limit.retryAt.toISOString() : null,
    estimatedResetAt: input.limit.retryAt.toISOString(),
    resetReported: input.limit.reported,
  };
}

/** Logs `agent.quota_exhausted`; never fails the caller. */
export async function logAgentQuotaExhausted(
  db: Db,
  input: {
    agent: { id: string; companyId: string; adapterType: string };
    runId: string;
    issueId?: string | null;
    limit: ProviderLimitFailure;
  },
): Promise<void> {
  if (input.limit.kind !== "quota") return;
  await logActivity(db, {
    companyId: input.agent.companyId,
    actorType: "system",
    actorId: "provider_limit",
    agentId: input.agent.id,
    runId: input.runId,
    issueId: input.issueId ?? null,
    action: AGENT_QUOTA_EXHAUSTED_ACTION,
    entityType: "agent",
    entityId: input.agent.id,
    details: agentQuotaExhaustedDetails({ adapterType: input.agent.adapterType, limit: input.limit }),
  }).catch((err: unknown) => logger.warn({ err, agentId: input.agent.id }, "failed to log the agent quota exhaustion"));
}
