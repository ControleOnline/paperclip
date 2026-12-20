import { describe, expect, it } from "vitest";
import { allocateSubscriptionCost, calendarMonthFraction } from "./subscription-allocation.js";

const sum = (values: Record<string, number>) => Object.values(values).reduce((a, b) => a + b, 0);

describe("calendarMonthFraction", () => {
  it("counts a full calendar month as exactly one", () => {
    expect(calendarMonthFraction(new Date("2026-02-01T00:00:00Z"), new Date("2026-03-01T00:00:00Z"))).toBe(1);
  });

  it("prorates by the length of each month the period touches", () => {
    // 15 of 30 days in November, then 31 of 31 in December.
    const fraction = calendarMonthFraction(new Date("2026-11-16T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
    expect(fraction).toBeCloseTo(1.5, 10);
  });

  it("is zero for an empty or inverted period", () => {
    const at = new Date("2026-05-10T00:00:00Z");
    expect(calendarMonthFraction(at, at)).toBe(0);
    expect(calendarMonthFraction(at, new Date("2026-05-01T00:00:00Z"))).toBe(0);
  });
});

describe("allocateSubscriptionCost", () => {
  const now = new Date("2027-01-01T00:00:00Z");

  it("prorates the monthly fee by days in the period", () => {
    const result = allocateSubscriptionCost({
      monthlyCents: "20000.0000000",
      periodStart: "2026-11-01T00:00:00Z",
      periodEnd: "2026-11-16T00:00:00Z",
      shares: [{ id: "a", weightCents: 1 }],
      now,
    });
    expect(result.poolCents).toBe(10_000);
    expect(result.allocations).toEqual({ a: 10_000 });
    expect(result.unallocatedCents).toBe(0);
  });

  it("splits the pool proportionally to each task's weight", () => {
    const result = allocateSubscriptionCost({
      monthlyCents: 10_000,
      periodStart: "2026-12-01T00:00:00Z",
      periodEnd: "2027-01-01T00:00:00Z",
      shares: [{ id: "a", weightCents: 300 }, { id: "b", weightCents: 100 }, { id: "c", weightCents: 0 }],
      now,
    });
    expect(result.poolCents).toBe(10_000);
    expect(result.allocations).toEqual({ a: 7_500, b: 2_500, c: 0 });
  });

  it("rounds to whole cents so the parts always sum to the pool", () => {
    const result = allocateSubscriptionCost({
      monthlyCents: 100,
      periodStart: "2026-12-01T00:00:00Z",
      periodEnd: "2027-01-01T00:00:00Z",
      shares: [{ id: "a", weightCents: 1 }, { id: "b", weightCents: 1 }, { id: "c", weightCents: 1 }],
      now,
    });
    expect(result.poolCents).toBe(100);
    expect(sum(result.allocations)).toBe(100);
    // The leftover cent goes to the first share on a tie.
    expect(result.allocations).toEqual({ a: 34, b: 33, c: 33 });
    for (const values of [[7, 13, 19, 23], [0.01, 0.02, 999.97], [1e6, 1, 1, 1]]) {
      const many = allocateSubscriptionCost({
        monthlyCents: "4999.9900000",
        periodStart: "2026-12-03T00:00:00Z",
        periodEnd: "2026-12-29T07:00:00Z",
        shares: values.map((weightCents, index) => ({ id: String(index), weightCents })),
        now,
      });
      expect(sum(many.allocations)).toBe(many.poolCents);
      expect(Object.values(many.allocations).every(value => Number.isInteger(value) && value >= 0)).toBe(true);
    }
  });

  it("leaves the pool unallocated when total weight is zero", () => {
    const result = allocateSubscriptionCost({
      monthlyCents: 2_000,
      periodStart: "2026-12-01T00:00:00Z",
      periodEnd: "2027-01-01T00:00:00Z",
      shares: [{ id: "a", weightCents: 0 }, { id: "b", weightCents: Number.NaN }, { id: "c", weightCents: -5 }],
      now,
    });
    expect(result.poolCents).toBe(2_000);
    expect(result.allocations).toEqual({ a: 0, b: 0, c: 0 });
    expect(result.unallocatedCents).toBe(2_000);
  });

  it("does not prorate an open-start period", () => {
    const result = allocateSubscriptionCost({
      monthlyCents: 2_000,
      periodStart: null,
      periodEnd: null,
      shares: [{ id: "a", weightCents: 10 }],
      now,
    });
    expect(result.poolCents).toBeNull();
    expect(result.allocations).toEqual({ a: 0 });
  });

  it("caps an open or future period end at now", () => {
    const open = allocateSubscriptionCost({
      monthlyCents: 3_000,
      periodStart: "2026-12-01T00:00:00Z",
      periodEnd: undefined,
      shares: [{ id: "a", weightCents: 1 }],
      now: new Date("2026-12-11T00:00:00Z"),
    });
    // 10 of 31 days.
    expect(open.poolCents).toBe(Math.round(3_000 * 10 / 31));
    const future = allocateSubscriptionCost({
      monthlyCents: 3_000,
      periodStart: "2026-12-01T00:00:00Z",
      periodEnd: "2027-06-01T00:00:00Z",
      shares: [{ id: "a", weightCents: 1 }],
      now: new Date("2026-12-11T00:00:00Z"),
    });
    expect(future.poolCents).toBe(open.poolCents);
  });
});
