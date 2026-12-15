import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSecretCache, resolveSecretCached } from "../src/auth.js";

// The host allows a plugin only a few secret resolutions per minute; a burst of
// issue events must not spend them, or the scheduled sync cannot get its token.
describe("cached secret resolution", () => {
  const ref = { type: "secret_ref", secretId: "secret-gh-token" } as never;
  beforeEach(() => clearSecretCache());

  it("resolves the token once for a burst of events", async () => {
    const resolve = vi.fn(async () => "token-value");
    const ctx = { secrets: { resolve } } as never;
    for (let i = 0; i < 50; i++) {
      expect(await resolveSecretCached(ctx, ref, { companyId: "co-1", configPath: "token" })).toBe("token-value");
    }
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("resolves again after the cache expires, per company, or after clearing", async () => {
    let t = 0;
    const resolve = vi.fn(async () => "token-value");
    const ctx = { secrets: { resolve } } as never;
    await resolveSecretCached(ctx, ref, { companyId: "co-1", configPath: "token" }, () => t);
    await resolveSecretCached(ctx, ref, { companyId: "co-2", configPath: "token" }, () => t);
    expect(resolve).toHaveBeenCalledTimes(2);
    t = 6 * 60_000;
    await resolveSecretCached(ctx, ref, { companyId: "co-1", configPath: "token" }, () => t);
    expect(resolve).toHaveBeenCalledTimes(3);
    clearSecretCache();
    await resolveSecretCached(ctx, ref, { companyId: "co-1", configPath: "token" }, () => t);
    expect(resolve).toHaveBeenCalledTimes(4);
  });
});
