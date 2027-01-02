import { parseProviderQuotaClockReset } from "./provider-quota-reset.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, PROVIDER_LIMIT_MAX_WAIT_MS } from "./system-recovery-state.js";

/**
 * ControleOnline fork: a run that fails because the provider account is out of
 * allowance (free-tier quota, daily quota, rate limit, 429) is a wait, not an
 * agent error. Any adapter's message is classified here, so the run records
 * the `provider_quota` family and the time the allowance returns. Paperclip
 * then keeps the agent idle, holds its new work until that time and wakes the
 * task again (or the model fallback moves it to the next model).
 */
export interface ProviderLimitFailure {
  kind: "rate_limit" | "quota";
  /** When the provider is expected to accept work again. */
  retryAt: Date;
  /** False when the provider did not say when; the default wait applies. */
  reported: boolean;
}

/** A per-minute wait when a rate limit gives no retry time. */
const RATE_LIMIT_DEFAULT_WAIT_MS = 60_000;
/** Never trust a stated wait beyond a weekly limit's reset; quota evidence expires then (#88). */
const MAX_WAIT_MS = PROVIDER_LIMIT_MAX_WAIT_MS;

const QUOTA_RE =
  /exceeded your current quota|exhausted your (?:daily )?quota|quota (?:has been )?(?:exceeded|exhausted)|daily quota|RESOURCE_EXHAUSTED|insufficient[_\s](?:quota|credits?|balance)|out of credits|credit balance is too low|exceeds? your (?:available |remaining )?credits?|usage limit|free[\s_-]?tier|payment required|\b402\b/i;
/** A daily allowance. Google adds a seconds-long retry hint even to these (#15). */
const DAILY_QUOTA_RE = /daily quota|per[s-]?day|rpd/i;
const RATE_LIMIT_RE =
  /\b429\b|rate[\s_-]?limit(?:ed)?|too many requests|requests? per (?:minute|min|day)|tokens? per (?:minute|min)|\b(?:rpm|tpm|rpd)\b/i;

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

function unitMs(unit: string) {
  const u = unit.toLowerCase();
  if (u.startsWith("ms") || u.startsWith("milli")) return UNIT_MS.ms!;
  if (u.startsWith("h")) return UNIT_MS.h!;
  if (u.startsWith("m")) return UNIT_MS.m!;
  return UNIT_MS.s!;
}

/** The wait the provider states: "Please retry in 54.2s", "retryDelay": "54s", "Retry-After: 30". */
export function parseProviderRetryDelayMs(message: string): number | null {
  const patterns = [
    /retry (?:again )?(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)\b/i,
    /"?retry_?delay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)\s*(ms|s|m|h)?"?/i,
    /retry-after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i,
    /try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)\b/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (!match) continue;
    const value = Number.parseFloat(match[1]!);
    if (!Number.isFinite(value) || value < 0) continue;
    return Math.ceil(value * unitMs(match[2] ?? "s"));
  }
  return null;
}

/**
 * Classifies a run failure as a provider allowance limit. `fallbackWaitMs` is
 * the wait to use when the provider does not state one for a quota (for
 * example the agent's `modelFallback.restoreAfterMinutes`).
 */
export function classifyProviderLimitFailure(input: {
  errorMessage?: string | null;
  errorCode?: string | null;
  errorFamily?: string | null;
  retryNotBefore?: string | null;
  now: Date;
  fallbackWaitMs?: number | null;
}): ProviderLimitFailure | null {
  const message = input.errorMessage ?? "";
  const daily = DAILY_QUOTA_RE.test(message);
  const quota = daily || QUOTA_RE.test(message) || input.errorCode === "provider_quota" || input.errorFamily === "provider_quota";
  const rateLimited = RATE_LIMIT_RE.test(message);
  if (!quota && !rateLimited) return null;
  const now = input.now.getTime();
  const kind: ProviderLimitFailure["kind"] = quota ? "quota" : "rate_limit";
  const cap = (at: number) => new Date(Math.min(Math.max(at, now + 1000), now + MAX_WAIT_MS));

  const stated = input.retryNotBefore ? Date.parse(input.retryNotBefore) : Number.NaN;
  // The adapter's own reset time is authoritative.
  if (Number.isFinite(stated) && stated > now) return { kind, retryAt: new Date(stated), reported: true };
  const statedDelay = parseProviderRetryDelayMs(message);
  // A daily quota does not come back in seconds: such a hint is not its reset.
  const delay = daily && statedDelay !== null && statedDelay <= 5 * 60_000 ? null : statedDelay;
  if (delay !== null) return { kind: delay <= 5 * 60_000 ? "rate_limit" : kind, retryAt: cap(now + delay), reported: true };
  const clock = parseProviderQuotaClockReset(message, input.now);
  if (clock && clock.getTime() > now) return { kind, retryAt: cap(clock.getTime()), reported: true };
  const fallback = kind === "rate_limit" ? RATE_LIMIT_DEFAULT_WAIT_MS
    : input.fallbackWaitMs && input.fallbackWaitMs > 0 ? input.fallbackWaitMs : PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS;
  return { kind, retryAt: cap(now + fallback), reported: false };
}
