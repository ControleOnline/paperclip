import { sql, type SQLWrapper } from "drizzle-orm";

/** Billing inference for runs whose agent has no AI connection selected.
 * A local CLI adapter runs on its vendor's subscription, so when the run did
 * not report billing (or reported a runtime such as acpx as its provider) the
 * provider follows the model family and the billing is subscription_included,
 * but only when the adapter and model family agree. Anything else stays
 * unknown: routed models (openrouter/...) and adapters like opencode bill
 * through someone else. Read paths reuse the same table in SQL, because the
 * ledger is hashed and never rewritten. */

export type ModelFamily = "anthropic" | "openai" | "google";

/** Patterns are valid both as JavaScript RegExp and PostgreSQL ARE (no \b). */
export const MODEL_FAMILY_PATTERNS: Record<ModelFamily, string> = {
  anthropic: "^claude([-_.]|$)|(^|[-_.])(opus|sonnet|haiku)([-_.]|$)",
  openai: "^(gpt|chatgpt|codex)([-_.]|$)|^o[0-9]+([-_.]|$)|(^|[-_.])codex([-_.]|$)",
  google: "^gemini([-_.]|$)",
};

/** Local CLI adapters and the model family whose subscription they run on. */
export const LOCAL_SUBSCRIPTION_ADAPTERS: Record<string, ModelFamily> = {
  claude_local: "anthropic",
  codex_local: "openai",
  gemini_local: "google",
};

/** Runtimes that report themselves as the provider instead of the vendor. */
export const RUNTIME_PROVIDERS = ["acpx", "acpx_runtime", "acpx_local"] as const;

const unknownValues = new Set(["", "unknown"]);

export function modelFamily(model: string | null | undefined): ModelFamily | null {
  const value = model?.trim().toLowerCase();
  // A routed id (openrouter/anthropic/claude-...) bills through the router.
  if (!value || value.includes("/")) return null;
  for (const family of Object.keys(MODEL_FAMILY_PATTERNS) as ModelFamily[]) {
    if (new RegExp(MODEL_FAMILY_PATTERNS[family]).test(value)) return family;
  }
  return null;
}

const isUnknown = (value: string | null | undefined) => value == null || unknownValues.has(value.trim().toLowerCase());
const isRuntimeProvider = (value: string | null | undefined) =>
  value != null && (RUNTIME_PROVIDERS as readonly string[]).includes(value.trim().toLowerCase());

export interface BillingInferenceInput {
  adapterType?: string | null;
  provider?: string | null;
  biller?: string | null;
  model?: string | null;
  billingType?: string | null;
}

export interface BillingInferenceResult {
  provider: string;
  biller: string;
  billingType: string;
  inferred: boolean;
  family: ModelFamily | null;
}

export function inferBilling(input: BillingInferenceInput): BillingInferenceResult {
  const provider = isUnknown(input.provider) ? "unknown" : input.provider!;
  const biller = isUnknown(input.biller) ? provider : input.biller!;
  const billingType = isUnknown(input.billingType) ? "unknown" : input.billingType!;
  const unchanged: BillingInferenceResult = { provider, biller, billingType, inferred: false, family: null };
  const providerMissing = isUnknown(input.provider) || isRuntimeProvider(input.provider);
  const billingMissing = billingType === "unknown";
  if (!providerMissing && !billingMissing) return unchanged;
  const family = modelFamily(input.model);
  if (!family) return unchanged;
  // A biller that only repeats the runtime or the missing provider follows it.
  const inferredBiller = (inferredProvider: string) =>
    isUnknown(input.biller) || isRuntimeProvider(input.biller) || input.biller === input.provider ? inferredProvider : biller;
  if (billingMissing) {
    const adapterFamily = input.adapterType ? LOCAL_SUBSCRIPTION_ADAPTERS[input.adapterType] : undefined;
    // Only a missing or runtime-reported provider is inferred. An explicit
    // provider (openai, opencode, ...) that left billing unknown may be an API
    // key, so it keeps its unknown billing.
    if (adapterFamily !== family || !providerMissing) return unchanged;
    return { provider: family, biller: inferredBiller(family), billingType: "subscription_included", inferred: true, family };
  }
  // Billing is known; only the runtime-reported provider is replaced.
  return { provider: family, biller: inferredBiller(family), billingType, inferred: true, family };
}

/** Evidence text recorded in pricing provenance for an inferred receipt. */
export function billingInferenceEvidence(input: BillingInferenceInput, result: BillingInferenceResult) {
  return `billing inferred without an AI connection: adapter ${input.adapterType ?? "unknown"}, model family ${result.family ?? "unknown"}`
    + ` (reported provider ${input.provider ?? "unknown"}, billing ${input.billingType ?? "unknown"})`;
}

/** SQL twin of inferBilling's subscription rule for historical events whose
 * billing_type is 'unknown': true when the agent's local adapter matches the
 * model family and the recorded provider is missing or a runtime. Pass
 * column references or raw SQL fragments. */
export function inferableBillingSql(columns: { billingType: SQLWrapper; provider: SQLWrapper; model: SQLWrapper; adapterType: SQLWrapper }) {
  const runtimeProviders = sql.join(RUNTIME_PROVIDERS.map(value => sql`${value}`), sql`, `);
  const cases = Object.entries(LOCAL_SUBSCRIPTION_ADAPTERS).map(([adapter, family]) => sql`(${columns.adapterType} = ${adapter}
    and lower(coalesce(${columns.model}, '')) ~ ${MODEL_FAMILY_PATTERNS[family]}
    and lower(coalesce(${columns.provider}, '')) in ('', 'unknown', ${runtimeProviders}))`);
  return sql`((${columns.billingType} = 'unknown'
    and position('/' in coalesce(${columns.model}, '')) = 0
    and (${sql.join(cases, sql` or `)})) is true)`;
}
