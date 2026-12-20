import { and, eq, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { billingInferenceEvidence, inferBilling, type BillingInferenceResult } from "./billing-inference.js";

/** A legacy run's receipt can stay not-ready forever: its process died before
 * the final usage and no legacy process settlement was recorded, so neither
 * the closed legacy receipt source nor the native timeout ever applies. Waiting
 * is bounded: past this wait, with no retry still scheduled, its last usage
 * checkpoint settles as a partial receipt (cost_status 'partial'). A late
 * receipt still reconciles it (accountingReceiptUnavailable). */
export const LEGACY_PARTIAL_RECEIPT_WAIT_MS = 60 * 60_000;

const legacyReceiptNeverReady = sql`${heartbeatRuns.runtimeMode} = 'legacy'
  and ${heartbeatRuns.status} in ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted')
  and ${heartbeatRuns.usageJson}->>'accountingReceiptReady' = 'false'
  and ${heartbeatRuns.usageJson}->>'accountingCaptureFailed' is distinct from 'true'`;
// The later of the wait bound and a scheduled retry; the wake query uses it too.
const legacyPartialReceiptDueAt = sql`greatest(coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})
    + make_interval(secs => ${LEGACY_PARTIAL_RECEIPT_WAIT_MS / 1000}),
  coalesce(${heartbeatRuns.scheduledRetryAt}, '-infinity'::timestamptz))`;

export function legacyReceiptWaitPassed(at: Date = new Date()) {
  return sql`${legacyReceiptNeverReady} and ${legacyPartialReceiptDueAt} <= ${at.toISOString()}::timestamptz`;
}

/** Earliest future partial-receipt bound (or scheduled retry, if later) of a
 * pending legacy run, as the reconciler's next wake in epoch ms. */
export async function readLegacyPartialReceiptWakeAt(db: Db, cutoff: Date): Promise<number | null> {
  const [legacy] = await db.select({ at: sql<Date | string | null>`min(${legacyPartialReceiptDueAt})` })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.costAccountingPending, true), isNull(heartbeatRuns.costAccountedAt),
      legacyReceiptNeverReady,
      // Only future bounds, like the closure wake.
      sql`${legacyPartialReceiptDueAt} > ${cutoff.toISOString()}::timestamptz`));
  return legacy?.at == null ? null : new Date(legacy.at).getTime() + 1;
}

/** Appends one bounded evidence note; provenance evidence is capped at 1000. */
export function withEvidence(provenance: Record<string, unknown>, note: string) {
  const evidence = [typeof provenance.evidence === "string" ? provenance.evidence : null, note].filter(Boolean).join("; ");
  return { source: "unknown", version: "accounting-receipt/v1", ...provenance,
    evidence: evidence.length > 1000 ? `${evidence.slice(0, 997)}...` : evidence };
}

export const PARTIAL_RECEIPT_EVIDENCE = `final usage never became ready; settled from the last usage checkpoint as a partial receipt after ${LEGACY_PARTIAL_RECEIPT_WAIT_MS / 60_000} minutes`;

/** "partial" only names a checkpoint whose money is known: a priced charge or
 * subscription-included usage. Billable usage without a price stays "unpriced"
 * so it keeps counting as unavailable cost instead of settling as US$ 0. */
export function partialReceiptCostStatus(input: { costUsd: string | number | null; billingType: string; hasBillableEvidence: boolean }) {
  return input.costUsd === null && input.billingType !== "subscription_included" && input.hasBillableEvidence
    ? "unpriced" as const : "partial" as const;
}

export function partialReceiptActivity(run: { companyId: string; id: string; agentId: string }) {
  return { companyId: run.companyId, actorType: "system" as const, actorId: "cost_accounting",
    action: "cost.accounting_partial_receipt", entityType: "heartbeat_run", entityId: run.id, runId: run.id, agentId: run.agentId,
    details: { reason: "Final usage never became ready for this legacy run; its last usage checkpoint was recorded as a partial receipt. A late receipt will still reconcile it.",
      waitMinutes: LEGACY_PARTIAL_RECEIPT_WAIT_MS / 60_000 } };
}

const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;

/** Without an AI connection a local CLI agent reports no billing (or the acpx
 * runtime as provider); infer vendor and subscription from its adapter and
 * model. Uninferred receipts keep their recorded identity exactly as before. */
export function resolveReceiptBilling(usage: Record<string, unknown>, adapterType: string | null) {
  const input = { adapterType, provider: text(usage.provider), biller: text(usage.biller),
    model: text(usage.model), billingType: text(usage.billingType) };
  const billing: BillingInferenceResult = inferBilling(input);
  return {
    billing,
    billingType: billing.inferred ? billing.billingType : text(usage.billingType) ?? "unknown",
    provider: billing.inferred ? billing.provider : text(usage.provider) ?? "unknown",
    biller: billing.inferred ? billing.biller : text(usage.biller) ?? text(usage.provider) ?? "unknown",
    // Usage as the pricing estimator should read it.
    estimationUsage: billing.inferred ? { ...usage, provider: billing.provider, biller: billing.biller, billingType: billing.billingType } : usage,
    evidence: billing.inferred ? billingInferenceEvidence(input, billing) : null,
    // Auditable: the run's reported provider/billing stay as recorded.
    usagePatch: billing.inferred ? { billingInferred: true, billingInference: { provider: billing.provider, biller: billing.biller,
      billingType: billing.billingType, adapterType, family: billing.family } } : {},
  };
}
