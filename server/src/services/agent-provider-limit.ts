import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import type { AgentProviderLimit } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  agentProviderLimitCooldowns,
  type AgentProviderLimitCooldown,
} from "./native-runtime/native-startup-retry.js";
import { describeModelConfiguration, modelSwitchedSince, readModelFallbackState } from "./model-fallback.js";

type AgentRow = Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">;

/**
 * ControleOnline fork (#14, #18): derives what the board shows next to an
 * agent and its tasks while the agent cannot use its primary model.
 *
 * A provider limit wins: new work waits for it (see provider-limit-wait), so
 * its reset is the time the agent is back. The limit does not hold an agent
 * that moved to a fallback model option after it; that agent works, and the
 * time shown is when its primary configuration returns.
 */
export function deriveAgentProviderLimit(
  agent: AgentRow,
  cooldown: AgentProviderLimitCooldown | null,
  now: Date,
): AgentProviderLimit | null {
  const runtimeConfig = (agent.runtimeConfig as Record<string, unknown> | null) ?? {};
  // Router-bound agents pick another account instead of waiting for the limit.
  const routed = (runtimeConfig.aiConnection as { mode?: unknown } | undefined)?.mode === "router";
  const state = readModelFallbackState(agent);
  if (cooldown && !routed && !(state && modelSwitchedSince(agent, cooldown.observedAt))) {
    return {
      kind: "provider_limit",
      resetAt: cooldown.resetAt.toISOString(),
      reported: cooldown.resetReported,
      category: cooldown.category,
      since: cooldown.observedAt.toISOString(),
      activeModel: null,
      primaryModel: null,
      reason: null,
    };
  }
  if (!state) return null;
  const restoreAt = Date.parse(state.restoreAt);
  if (!Number.isFinite(restoreAt) || restoreAt <= now.getTime()) return null;
  return {
    kind: "model_fallback",
    resetAt: new Date(restoreAt).toISOString(),
    reported: true,
    category: "model_fallback",
    since: typeof state.switchedAt === "string" ? state.switchedAt : null,
    activeModel: describeModelConfiguration({
      adapterType: agent.adapterType,
      adapterConfig: (agent.adapterConfig as Record<string, unknown> | null) ?? {},
    }),
    primaryModel: describeModelConfiguration({
      adapterType: state.primary.adapterType,
      adapterConfig: state.primary.adapterConfig ?? {},
    }),
    reason: typeof state.reason === "string" ? state.reason : null,
  };
}

/**
 * Provider limit state for many agents of one company with one evidence
 * query. A failed read logs and returns no limits: this is display data and
 * must never fail the agent read.
 */
export async function agentProviderLimits(
  db: Db,
  companyId: string,
  rows: readonly AgentRow[],
  now = new Date(),
): Promise<Map<string, AgentProviderLimit | null>> {
  const agentsInCompany = rows.filter((row) => row.companyId === companyId);
  const cooldowns = await agentProviderLimitCooldowns(db, {
    companyId,
    agentIds: agentsInCompany.map((row) => row.id),
    now,
  }).catch((err: unknown) => {
    logger.warn({ err, companyId }, "provider limit evidence unavailable for agent read");
    return new Map<string, AgentProviderLimitCooldown>();
  });
  const result = new Map<string, AgentProviderLimit | null>();
  for (const row of agentsInCompany) {
    result.set(row.id, deriveAgentProviderLimit(row, cooldowns.get(row.id) ?? null, now));
  }
  return result;
}
