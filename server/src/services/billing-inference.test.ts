import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { inferableBillingSql, inferBilling, modelFamily } from "./billing-inference.js";

describe("modelFamily", () => {
  it.each([
    ["claude-opus-5-5", "anthropic"], ["claude-sonnet-5", "anthropic"], ["opus", "anthropic"], ["sonnet", "anthropic"], ["haiku-4", "anthropic"],
    ["gpt-5.1-codex", "openai"], ["o3", "openai"], ["o4-mini", "openai"], ["codex-mini", "openai"],
    ["gemini-3.5-flash-lite", "google"], ["Gemini-2.5-Pro", "google"],
  ])("maps %s to %s", (model, family) => expect(modelFamily(model)).toBe(family));

  it.each(["openrouter/anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5", "kimi-k2", "grok-4", "unknown", "", null, undefined])(
    "does not infer a family for %s", model => expect(modelFamily(model)).toBeNull());
});

describe("inferBilling", () => {
  it("infers anthropic subscription for claude_local on the acpx runtime", () => {
    expect(inferBilling({ adapterType: "claude_local", provider: "acpx", model: "claude-opus-5-5", billingType: "unknown" }))
      .toEqual({ provider: "anthropic", biller: "anthropic", billingType: "subscription_included", inferred: true, family: "anthropic" });
  });

  it("infers google subscription for gemini_local without a reported billing type", () => {
    expect(inferBilling({ adapterType: "gemini_local", provider: "acpx", model: "gemini-3.5-flash-lite" }))
      .toMatchObject({ provider: "google", biller: "google", billingType: "subscription_included", inferred: true });
  });

  it("infers openai subscription for codex_local with a missing provider", () => {
    expect(inferBilling({ adapterType: "codex_local", provider: null, model: "gpt-5.1-codex", billingType: null }))
      .toMatchObject({ provider: "openai", billingType: "subscription_included", inferred: true });
  });

  it("keeps opencode with an openrouter model unknown", () => {
    expect(inferBilling({ adapterType: "opencode_local", provider: "opencode", model: "openrouter/anthropic/claude-sonnet-5", billingType: "unknown" }))
      .toEqual({ provider: "opencode", biller: "opencode", billingType: "unknown", inferred: false, family: null });
    expect(inferBilling({ adapterType: "opencode_local", provider: "acpx", model: "claude-sonnet-5", billingType: "unknown" }))
      .toMatchObject({ billingType: "unknown", inferred: false });
  });

  it("does not infer subscription when the adapter and model family disagree", () => {
    expect(inferBilling({ adapterType: "claude_local", provider: "acpx", model: "gemini-3.5-flash-lite", billingType: "unknown" }))
      .toMatchObject({ provider: "acpx", billingType: "unknown", inferred: false });
    expect(inferBilling({ adapterType: "process", provider: "acpx", model: "claude-opus-5-5", billingType: "unknown" }))
      .toMatchObject({ billingType: "unknown", inferred: false });
  });

  it("keeps an explicit provider with unknown billing unknown", () => {
    expect(inferBilling({ adapterType: "codex_local", provider: "openai", model: "gpt-6-astra", billingType: "unknown" }))
      .toMatchObject({ provider: "openai", billingType: "unknown", inferred: false });
  });

  it("leaves explicit metered_api billing untouched", () => {
    expect(inferBilling({ adapterType: "claude_local", provider: "anthropic", biller: "anthropic", model: "claude-opus-5-5", billingType: "metered_api" }))
      .toEqual({ provider: "anthropic", biller: "anthropic", billingType: "metered_api", inferred: false, family: null });
  });

  it("replaces only a runtime-reported provider when billing is known", () => {
    expect(inferBilling({ adapterType: "claude_local", provider: "acpx", model: "claude-sonnet-5", billingType: "metered_api" }))
      .toMatchObject({ provider: "anthropic", biller: "anthropic", billingType: "metered_api", inferred: true });
  });

  it("keeps a distinct reported biller", () => {
    expect(inferBilling({ adapterType: "claude_local", provider: "acpx", biller: "bedrock", model: "claude-sonnet-5", billingType: "unknown" }))
      .toMatchObject({ provider: "anthropic", biller: "bedrock", billingType: "subscription_included", inferred: true });
  });
});

describe("inferableBillingSql", () => {
  it("renders one parameterized predicate per local adapter family", () => {
    const query = new PgDialect().sqlToQuery(inferableBillingSql({ billingType: sql`e.billing_type`, provider: sql`e.provider`,
      model: sql`e.model`, adapterType: sql`a.adapter_type` }));
    expect(query.sql).toContain("e.billing_type = 'unknown'");
    expect(query.params).toEqual(expect.arrayContaining(["claude_local", "codex_local", "gemini_local", "acpx"]));
    expect(query.sql).not.toContain("claude_local");
  });
});
