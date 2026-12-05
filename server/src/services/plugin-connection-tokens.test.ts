import { describe, expect, it, vi } from "vitest";
import { createPluginConnectionTokens, type PluginConnectionCandidate } from "./plugin-connection-tokens.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";

function connection(overrides: Partial<PluginConnectionCandidate> = {}): PluginConnectionCandidate {
  return {
    id: "conn-1",
    companyId: COMPANY,
    enabled: true,
    status: "active",
    credentialPolicy: "shared",
    credentialSecretIds: ["secret-access", "secret-refresh"],
    ...overrides,
  };
}

function setup(options: { conn?: PluginConnectionCandidate | null; bound?: string[]; headers?: Record<string, string> } = {}) {
  const resolveHeaders = vi.fn(async () => options.headers ?? { Authorization: "Bearer fresh-token" });
  const boundSecretIds = vi.fn(async (_companyId: string, ids: string[]) => (options.bound ?? ["secret-access"]).filter((id) => ids.includes(id)));
  const tokens = createPluginConnectionTokens({
    pluginId: "paperclip.github-issues",
    loadConnection: vi.fn(async () => (options.conn === undefined ? connection() : options.conn)),
    boundSecretIds,
    resolveHeaders,
  });
  return { tokens, resolveHeaders, boundSecretIds };
}

describe("plugin connection tokens", () => {
  it("returns the refreshed bearer token of a bound shared connection", async () => {
    const { tokens, resolveHeaders } = setup();
    await expect(tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" })).resolves.toEqual({ accessToken: "fresh-token", tokenType: "Bearer" });
    expect(resolveHeaders).toHaveBeenCalledWith(COMPANY, "conn-1");
  });

  it("refuses a connection none of whose credentials are bound to the plugin", async () => {
    const { tokens, resolveHeaders } = setup({ bound: [] });
    await expect(tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" })).rejects.toMatchObject({ details: { code: "binding_missing" } });
    expect(resolveHeaders).not.toHaveBeenCalled();
  });

  it("refuses personal and per-agent connections", async () => {
    for (const credentialPolicy of ["per_user", "per_agent"]) {
      const { tokens, resolveHeaders } = setup({ conn: connection({ credentialPolicy }) });
      await expect(tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" })).rejects.toMatchObject({ details: { code: "connection_not_shared" } });
      expect(resolveHeaders).not.toHaveBeenCalled();
    }
  });

  it("refuses inactive, missing and cross-company connections", async () => {
    await expect(setup({ conn: connection({ enabled: false }) }).tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" }))
      .rejects.toMatchObject({ details: { code: "connection_inactive" } });
    await expect(setup({ conn: null }).tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" })).rejects.toMatchObject({ status: 404 });
    await expect(setup({ conn: connection({ companyId: "other" }) }).tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" }))
      .rejects.toMatchObject({ status: 404 });
  });

  it("fails clearly when the connection has no bearer credential", async () => {
    const { tokens } = setup({ headers: { "X-Api-Key": "k" } });
    await expect(tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" })).rejects.toMatchObject({ details: { code: "connection_token_missing" } });
  });

  it("rate limits token requests per company and plugin", async () => {
    const tokens = createPluginConnectionTokens({
      pluginId: "p",
      loadConnection: async () => connection(),
      boundSecretIds: async () => ["secret-access"],
      resolveHeaders: async () => ({ Authorization: "Bearer t" }),
      rateLimit: { maxAttempts: 2, windowMs: 60_000 },
      now: () => 1_000,
    });
    await tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" });
    await tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" });
    await expect(tokens.getAccessToken({ companyId: COMPANY, connectionId: "conn-1" })).rejects.toThrow(/Rate limit/);
  });
});
