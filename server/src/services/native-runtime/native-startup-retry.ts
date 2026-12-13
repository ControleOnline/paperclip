import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { readProviderFailure, type ProviderFailure } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { infrastructureRetryDelayMs, PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, PROVIDER_LIMIT_MAX_WAIT_MS } from "../system-recovery-state.js";
import { parseProviderQuotaClockReset } from "../provider-quota-reset.js";

/** Categories that report an exhausted account or request allowance. */
const PROVIDER_LIMIT_CATEGORIES = ["rate_limit", "quota_exhausted"];
/** Run errors that record an exhausted allowance without a typed provider failure. */
const PROVIDER_LIMIT_ERROR_CODES = ["native_provider_usage_limit", "provider_quota"];
/**
 * Limit evidence older than this is ignored, and no limit holds a retry longer.
 * ControleOnline fork (#88): a weekly limit's reset fits, so it is one wait.
 */
const NATIVE_PROVIDER_LIMIT_WINDOW_MS = PROVIDER_LIMIT_MAX_WAIT_MS;
const LIMIT_EVIDENCE_ROWS = 20;

type ProviderLimitEvidence = {
  resetAt: number;
  resetReported: boolean;
  category: string;
  sourceRunId: string | null;
  observedAt: number;
};

function limitEvidence(failure: ProviderFailure | null, observedAt: Date, sourceRunId: string | null): ProviderLimitEvidence | null {
  if (!failure || !PROVIDER_LIMIT_CATEGORIES.includes(failure.category)) return null;
  const observed = observedAt.getTime();
  const retryAt = failure.retryAt ? Date.parse(failure.retryAt) : Number.NaN;
  if (Number.isFinite(retryAt)) return { resetAt: retryAt, resetReported: true, category: failure.category, sourceRunId, observedAt: observed };
  // ACP harnesses report the reset only in the provider's own wording.
  const clockReset = parseProviderQuotaClockReset(failure.message, observedAt);
  return clockReset
    ? { resetAt: clockReset.getTime(), resetReported: true, category: failure.category, sourceRunId, observedAt: observed }
    : { resetAt: observed + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, resetReported: false, category: failure.category, sourceRunId, observedAt: observed };
}

export type AgentProviderLimitCooldown = {
  /** When the agent's provider allowance is expected to return. */
  resetAt: Date;
  /** False when no reset was reported and the default cooldown applies. */
  resetReported: boolean;
  category: string;
  /** The run whose failure recorded the latest reset. */
  sourceRunId: string | null;
  /** When that failure was observed. */
  observedAt: Date;
};

type LimitEvidenceRow = {
  id: string;
  status: string;
  errorCode: string | null;
  observedAt: Date;
  providerFailure: unknown;
  retryNotBefore: string | null;
  providerResponded?: boolean | null;
};

/**
 * The provider produced output in this run: it accepted work, so an earlier
 * limit no longer holds even when the run itself ended without succeeding
 * (cancelled by the task flow, nothing to do, operator stop).
 */
const providerRespondedSql = sql<boolean>`coalesce((${heartbeatRuns.resultJson} #>> '{usage,outputTokens}')::numeric, 0) > 0`;

function limitEvidenceFilters(input: { companyId: string; now: number }) {
  return [
    eq(heartbeatRuns.companyId, input.companyId),
    gte(heartbeatRuns.startedAt, new Date(input.now - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
    or(
      eq(heartbeatRuns.status, "succeeded"),
      providerRespondedSql,
      inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES),
      inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, PROVIDER_LIMIT_CATEGORIES),
    ),
  ];
}

/** Folds an agent's recent runs, newest first, into its latest provider limit. */
function foldLimitEvidence(
  rows: readonly LimitEvidenceRow[],
  initial: ProviderLimitEvidence | null,
  now: number,
): AgentProviderLimitCooldown | null {
  let latest = initial;
  for (const row of rows) {
    // The provider accepted work after this point, so its allowance was restored.
    if (row.status === "succeeded") break;
    let recorded = limitEvidence(readProviderFailure(row.providerFailure), row.observedAt, row.id);
    // The provider produced output after this point without reporting a limit.
    if (recorded === null && row.providerResponded === true && !PROVIDER_LIMIT_ERROR_CODES.includes(row.errorCode ?? "")) break;
    if (recorded === null && PROVIDER_LIMIT_ERROR_CODES.includes(row.errorCode ?? "")) {
      const reset = row.retryNotBefore ? Date.parse(row.retryNotBefore) : Number.NaN;
      const observedAt = row.observedAt.getTime();
      recorded = Number.isFinite(reset)
        ? { resetAt: reset, resetReported: true, category: "quota_exhausted", sourceRunId: row.id, observedAt }
        : { resetAt: observedAt + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, resetReported: false, category: "quota_exhausted", sourceRunId: row.id, observedAt };
    }
    if (recorded && (!latest || recorded.resetAt > latest.resetAt)) latest = recorded;
  }
  if (!latest || latest.resetAt <= now) return null;
  return {
    resetAt: new Date(Math.min(latest.resetAt, now + NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
    resetReported: latest.resetReported,
    category: latest.category,
    sourceRunId: latest.sourceRunId,
    observedAt: new Date(latest.observedAt),
  };
}

/**
 * The latest known provider limit for this agent, from the current failure or
 * from the agent's recent runs. A later successful run clears older evidence.
 * When a subscription is merged into a new one, evidence from before the merge
 * is stale and should be discarded by passing a cutoffTime.
 */
export async function agentProviderLimitCooldown(db: Db, input: {
  companyId: string;
  agentId: string;
  /** Excluded from the evidence; the caller supplies its own failure. */
  runId?: string;
  failure?: ProviderFailure | null;
  now: Date;
  /** Discard evidence observed before this time (e.g., from a merged subscription). */
  subscriptionCutoffAt?: Date;
}): Promise<AgentProviderLimitCooldown | null> {
  const now = input.now.getTime();
  const cutoffMs = input.subscriptionCutoffAt?.getTime() ?? 0;
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      observedAt: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`.mapWith(heartbeatRuns.updatedAt),
      providerFailure: sql<unknown>`${heartbeatRuns.resultJson} -> 'providerFailure'`,
      retryNotBefore: sql<string | null>`${heartbeatRuns.resultJson} ->> 'retryNotBefore'`,
      providerResponded: providerRespondedSql,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.agentId, input.agentId),
      ...(input.runId ? [ne(heartbeatRuns.id, input.runId)] : []),
      ...limitEvidenceFilters({ companyId: input.companyId, now }),
    ))
    .orderBy(desc(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`))
    .limit(LIMIT_EVIDENCE_ROWS);
  const filtered = cutoffMs > 0 ? rows.filter(row => row.observedAt.getTime() >= cutoffMs) : rows;
  return foldLimitEvidence(filtered, limitEvidence(input.failure ?? null, input.now, input.runId ?? null), now);
}

/**
 * The same evidence as `agentProviderLimitCooldown` for many agents of one
 * company in one query, for list views. Agents without an active limit are
 * absent from the result.
 */
export async function agentProviderLimitCooldowns(db: Db, input: {
  companyId: string;
  agentIds: readonly string[];
  now: Date;
}): Promise<Map<string, AgentProviderLimitCooldown>> {
  const result = new Map<string, AgentProviderLimitCooldown>();
  if (input.agentIds.length === 0) return result;
  const now = input.now.getTime();
  const observedAt = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
  const ranked = db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      // Epoch milliseconds keep the value driver-independent inside a subquery.
      observedAtMs: sql<number>`(extract(epoch from ${observedAt}) * 1000)::float8`.as("observed_at_ms"),
      providerFailure: sql<unknown>`${heartbeatRuns.resultJson} -> 'providerFailure'`.as("provider_failure"),
      retryNotBefore: sql<string | null>`${heartbeatRuns.resultJson} ->> 'retryNotBefore'`.as("retry_not_before"),
      providerResponded: sql<boolean>`${providerRespondedSql}`.as("provider_responded"),
      evidenceRank: sql<number>`row_number() over (partition by ${heartbeatRuns.agentId} order by ${observedAt} desc)`
        .as("evidence_rank"),
    })
    .from(heartbeatRuns)
    .where(and(
      inArray(heartbeatRuns.agentId, [...input.agentIds]),
      ...limitEvidenceFilters({ companyId: input.companyId, now }),
    ))
    .as("provider_limit_evidence");
  const rows = await db
    .select()
    .from(ranked)
    .where(lte(ranked.evidenceRank, LIMIT_EVIDENCE_ROWS))
    .orderBy(ranked.agentId, desc(ranked.observedAtMs));
  const byAgent = new Map<string, LimitEvidenceRow[]>();
  for (const row of rows) {
    const list = byAgent.get(row.agentId) ?? [];
    list.push({
      id: row.id,
      status: row.status,
      errorCode: row.errorCode,
      observedAt: new Date(Number(row.observedAtMs)),
      providerFailure: typeof row.providerFailure === "string" ? safeJson(row.providerFailure) : row.providerFailure,
      retryNotBefore: row.retryNotBefore,
      providerResponded: row.providerResponded === true || String(row.providerResponded) === "true",
    });
    byAgent.set(row.agentId, list);
  }
  for (const [agentId, agentRows] of byAgent) {
    const cooldown = foldLimitEvidence(agentRows, null, now);
    if (cooldown) result.set(agentId, cooldown);
  }
  return result;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Schedules a same-run bootstrap retry after a failure that provably came
 * before provider work. The attempt budget stays with the coordinator; this
 * adds exponential backoff and waits out a known provider limit.
 */
export async function planNativeStartupRetry(input: {
  db: Db;
  binding: { companyId: string; agentId: string; runId: string };
  attempt: number;
  retryable: boolean;
  failure: ProviderFailure | null;
  now: Date;
}): Promise<{ nextAttemptAt: Date | null; providerCooldownAt: Date | null }> {
  // Limit evidence only refines the schedule. A failed read must not stop the
  // failure from settling, so the retry falls back to plain backoff.
  const providerCooldownAt = await agentProviderLimitCooldown(input.db, {
    companyId: input.binding.companyId,
    agentId: input.binding.agentId,
    runId: input.binding.runId,
    failure: input.failure,
    now: input.now,
  }).then((cooldown) => cooldown?.resetAt ?? null, (error: unknown) => {
    logger.warn({ err: error, runId: input.binding.runId }, "native provider limit evidence unavailable");
    return null;
  });
  if (!input.retryable) return { nextAttemptAt: null, providerCooldownAt };
  // Persisted with the failure, so a restart keeps the same jitter.
  const sample = createHash("sha256").update(`${input.binding.runId}:${input.attempt}`)
    .digest().readUInt32BE(0) / 0xffffffff;
  const from = Math.max(input.now.getTime(), providerCooldownAt?.getTime() ?? 0);
  return {
    nextAttemptAt: new Date(from + infrastructureRetryDelayMs(input.attempt, sample)),
    providerCooldownAt,
  };
}

export function nativeStartupRetryExhaustedAction(attempts: number, providerCooldownAt: Date | null) {
  return `Provider startup failed on ${attempts} attempts before any provider work began. Automatic retries are stopped.${
    providerCooldownAt ? ` The provider usage limit for this agent is expected to reset at ${providerCooldownAt.toISOString()}.` : ""
  } Check the agent's AI connection and provider usage, then retry the task.`;
}

export function nativeStartupRetryWait(providerCooldownAt: Date | null) {
  return providerCooldownAt ? ` after the provider usage limit resets at ${providerCooldownAt.toISOString()}` : "";
}
