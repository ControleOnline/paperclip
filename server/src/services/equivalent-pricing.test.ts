import { describe, expect, it } from "vitest";
import { equivalentCostCents, lookupEquivalentRates } from "./equivalent-pricing.js";

describe("equivalentCostCents", () => {
  it("prices the opus alias at the claude-opus-5-5 rate card", () => {
    const price = equivalentCostCents({ model: "opus", inputTokens: 1_000_000, cachedInputTokens: 10_000_000, outputTokens: 100_000 });
    // 1M*4 + 10M*0.2 + 0.1M*20 = 4 + 2 + 2 = $8
    expect(price.cents).toBe(800);
    expect(price.rateVersion).toMatch(/^anthropic-standard/);
  });

  it("prices haiku and openai models", () => {
    expect(equivalentCostCents({ model: "claude-haiku-4-5", inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }).cents).toBe(100);
    expect(equivalentCostCents({ model: "gpt-6-sol", inputTokens: 0, cachedInputTokens: 0, outputTokens: 1_000_000 }).cents).toBe(1000);
  });

  it("treats free models as zero and unknown models as unpriced", () => {
    expect(equivalentCostCents({ model: "vendor/some-model:free", inputTokens: 5_000_000, cachedInputTokens: 0, outputTokens: 1 }).cents).toBe(0);
    expect(equivalentCostCents({ model: "mystery", inputTokens: 10, cachedInputTokens: 0, outputTokens: 0 }).cents).toBeNull();
    expect(equivalentCostCents({ model: "mystery", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }).cents).toBe(0);
    expect(lookupEquivalentRates(null)).toBeNull();
    expect(lookupEquivalentRates("constructor")).toBeNull();
  });

  it("ignores negative or non-finite counts", () => {
    expect(equivalentCostCents({ model: "opus", inputTokens: -5, cachedInputTokens: Number.NaN, outputTokens: 0 }).cents).toBe(0);
  });
});
