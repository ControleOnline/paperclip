import { describe, expect, it, vi } from "vitest";

import type { HostServices } from "../src/host-client-factory.js";
import { CapabilityDeniedError, createHostClientHandlers, InvocationScopeDeniedError } from "../src/host-client-factory.js";
import { createTestHarness } from "../src/testing.js";

function handlersWith(getAccessToken: ReturnType<typeof vi.fn>, capabilities: string[] = ["secrets.read-ref"]) {
  const services = { connections: { getAccessToken } } as unknown as HostServices;
  return createHostClientHandlers({ pluginId: "paperclip.test", capabilities: capabilities as never, services });
}

describe("connections.getAccessToken", () => {
  it("requires the secrets.read-ref capability", async () => {
    const getAccessToken = vi.fn();
    const handlers = handlersWith(getAccessToken, []);
    await expect(
      handlers["connections.getAccessToken"]({ connectionId: "conn-1", companyId: "company-a" }, { invocationScope: { companyId: "company-a" } }),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it("rejects a company outside the invocation scope", async () => {
    const getAccessToken = vi.fn();
    const handlers = handlersWith(getAccessToken);
    await expect(
      handlers["connections.getAccessToken"]({ connectionId: "conn-1", companyId: "company-b" }, { invocationScope: { companyId: "company-a" } }),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(handlers["connections.getAccessToken"]({ connectionId: "conn-1", companyId: "company-a" })).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it("passes the scoped company to the host service", async () => {
    const getAccessToken = vi.fn(async () => ({ accessToken: "fresh", tokenType: "Bearer" }));
    const handlers = handlersWith(getAccessToken);
    const context = { invocationScope: { companyId: "company-a" } };
    await expect(handlers["connections.getAccessToken"]({ connectionId: "conn-1" }, context)).resolves.toEqual({ accessToken: "fresh", tokenType: "Bearer" });
    expect(getAccessToken).toHaveBeenCalledWith({ connectionId: "conn-1", companyId: "company-a" }, context);
  });

  it("is available in the test harness behind the same capability", async () => {
    const manifest = { id: "paperclip.test", apiVersion: 1, version: "0.0.1", displayName: "t", description: "t", author: "t", categories: ["connector"], capabilities: ["secrets.read-ref"], entrypoints: { worker: "w.js" } } as never;
    const harness = createTestHarness({ manifest });
    await expect(harness.ctx.connections.getAccessToken("conn-1", { companyId: "co" })).resolves.toEqual({ accessToken: "connection-token:conn-1", tokenType: "Bearer" });
    const denied = createTestHarness({ manifest, capabilities: [] });
    await expect(denied.ctx.connections.getAccessToken("conn-1")).rejects.toThrow(/secrets.read-ref/);
  });
});
