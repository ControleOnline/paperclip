import { ANTHROPIC_RATE_CARDS } from "./anthropic-pricing.js";
import { CODEX_RATES, CODEX_RATE_VERSION } from "./codex-pricing.js";

/**
 * API-equivalent cost of token usage, for display only.
 *
 * Subscription runs are recorded at $0 because nothing is invoiced per token,
 * which hides what each task consumed. This prices recorded usage at the
 * provider's standard API rate card so an operator can compare tasks. It never
 * enters the cost ledger, budgets or invoices.
 *
 * Rates are USD per million tokens: [input, cached input, cache write, output].
 * Run usage carries no cache-write split, so uncached input is priced at the
 * input rate (a lower bound when cache writes happened).
 */
type Rates = readonly [string, string, string, string];

// Published standard rates not otherwise used for receipt pricing.
// https://platform.claude.com/docs/en/about-claude/pricing
const EXTRA_ANTHROPIC_RATES: Record<string, Rates> = {
  "claude-haiku-4-5": ["1", "0.1", "1.25", "5"],
};

const ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5",
  haiku: "claude-haiku-4-5",
};

export interface EquivalentUsage {
  model: string | null | undefined;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface EquivalentPrice {
  /** null when no rate card covers the model */
  cents: number | null;
  rateVersion: string | null;
}

function normalizeModel(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const withoutProvider = trimmed.includes("/") && !trimmed.endsWith(":free")
    ? trimmed.slice(trimmed.lastIndexOf("/") + 1)
    : trimmed;
  return Object.hasOwn(ALIASES, withoutProvider) ? ALIASES[withoutProvider] : withoutProvider;
}

export function lookupEquivalentRates(model: string | null | undefined): { rates: Rates; version: string } | null {
  if (!model) return null;
  const normalized = normalizeModel(model);
  if (normalized.endsWith(":free")) return { rates: ["0", "0", "0", "0"], version: "free-model" };
  if (Object.hasOwn(ANTHROPIC_RATE_CARDS, normalized)) {
    const card = ANTHROPIC_RATE_CARDS[normalized];
    return { rates: card.rates as unknown as Rates, version: card.version };
  }
  if (Object.hasOwn(EXTRA_ANTHROPIC_RATES, normalized)) {
    return { rates: EXTRA_ANTHROPIC_RATES[normalized], version: "anthropic-standard-equivalent" };
  }
  if (Object.hasOwn(CODEX_RATES, normalized)) return { rates: CODEX_RATES[normalized], version: CODEX_RATE_VERSION };
  return null;
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function equivalentCostCents(usage: EquivalentUsage): EquivalentPrice {
  const card = lookupEquivalentRates(usage.model);
  const input = safeCount(usage.inputTokens);
  const cached = safeCount(usage.cachedInputTokens);
  const output = safeCount(usage.outputTokens);
  if (!card) return { cents: input + cached + output > 0 ? null : 0, rateVersion: null };
  const [inputRate, cachedRate, , outputRate] = card.rates.map(Number);
  const usd = (input * inputRate + cached * cachedRate + output * outputRate) / 1_000_000;
  return { cents: Math.round(usd * 10_000) / 100, rateVersion: card.version };
}
