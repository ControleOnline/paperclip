import { centsToNumber, type MoneyInput } from "./money.js";

export interface SubscriptionAllocationShare {
  id: string;
  /** Usage weight, normally the task's API-equivalent cost in cents. */
  weightCents: number;
}

export interface SubscriptionAllocationInput {
  /** Monthly subscription commitment, in cents (exact decimal string or number). */
  monthlyCents: MoneyInput;
  /** Inclusive period start. Null or undefined means an open start: the fee
   * cannot be prorated without a bounded period, so nothing is allocated. */
  periodStart: Date | string | null | undefined;
  /** Period end. Null or undefined means "up to now". */
  periodEnd: Date | string | null | undefined;
  shares: SubscriptionAllocationShare[];
  /** Clock used for open-ended or future period ends (tests inject this). */
  now?: Date;
}

export interface SubscriptionAllocationResult {
  /** Fee prorated to the period, in whole cents; null when the period has an open start. */
  poolCents: number | null;
  /** Whole cents per share id; the values sum to poolCents unless total weight is zero. */
  allocations: Record<string, number>;
  /** Part of the pool not assigned to any share (all of it when total weight is zero). */
  unallocatedCents: number;
  /** Fraction of a month covered by the period (calendar-accurate). */
  monthFraction: number;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Fraction of calendar months covered by [start, end). Each UTC month counts
 * by its own length, so a full calendar month is exactly 1 and a 15-day slice
 * of a 30-day month is 0.5.
 */
export function calendarMonthFraction(start: Date, end: Date): number {
  if (end.getTime() <= start.getTime()) return 0;
  let fraction = 0;
  let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cursor.getTime() < end.getTime()) {
    const next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    const overlapStart = Math.max(cursor.getTime(), start.getTime());
    const overlapEnd = Math.min(next.getTime(), end.getTime());
    if (overlapEnd > overlapStart) fraction += (overlapEnd - overlapStart) / (next.getTime() - cursor.getTime());
    cursor = next;
  }
  return fraction;
}

/**
 * Split a subscription fee across tasks by usage ("rateio").
 *
 * The pool is the monthly fee prorated to the period by calendar days. A period
 * end in the future (or missing) is capped at `now`: only the fee accrued so
 * far is distributed. Each share gets pool × weight / totalWeight, rounded to
 * whole cents with the largest-remainder method so the parts sum exactly to
 * the pool. Zero total weight allocates nothing (the pool stays unallocated).
 * This is a display estimate, never a ledger entry.
 */
export function allocateSubscriptionCost(input: SubscriptionAllocationInput): SubscriptionAllocationResult {
  const allocations: Record<string, number> = {};
  for (const share of input.shares) allocations[share.id] = 0;
  const start = toDate(input.periodStart);
  if (!start) return { poolCents: null, allocations, unallocatedCents: 0, monthFraction: 0 };
  const now = input.now ?? new Date();
  const requestedEnd = toDate(input.periodEnd) ?? now;
  const end = requestedEnd.getTime() > now.getTime() ? now : requestedEnd;
  const monthFraction = calendarMonthFraction(start, end);
  let monthly = 0;
  try { monthly = centsToNumber(input.monthlyCents); } catch { monthly = 0; }
  const poolCents = Math.max(0, Math.round(monthly * monthFraction));

  const weights = input.shares.map(share => ({
    id: share.id,
    weight: Number.isFinite(share.weightCents) && share.weightCents > 0 ? share.weightCents : 0,
  }));
  const totalWeight = weights.reduce((sum, share) => sum + share.weight, 0);
  if (poolCents === 0 || totalWeight <= 0) return { poolCents, allocations, unallocatedCents: poolCents, monthFraction };

  let assigned = 0;
  const remainders: Array<{ id: string; remainder: number; weight: number; index: number }> = [];
  weights.forEach((share, index) => {
    const exact = (poolCents * share.weight) / totalWeight;
    const floor = Math.floor(exact);
    allocations[share.id] += floor;
    assigned += floor;
    remainders.push({ id: share.id, remainder: exact - floor, weight: share.weight, index });
  });
  // Largest remainder first; ties go to the heavier share, then input order.
  remainders.sort((a, b) => b.remainder - a.remainder || b.weight - a.weight || a.index - b.index);
  for (let left = poolCents - assigned, i = 0; left > 0 && remainders.length > 0; left--, i++) {
    allocations[remainders[i % remainders.length].id] += 1;
  }
  return { poolCents, allocations, unallocatedCents: 0, monthFraction };
}
