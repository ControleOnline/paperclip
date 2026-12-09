import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { teamPassProviderConfigSchema } from "@paperclipai/shared";
import {
  clearTeamPassReleaseCache,
  clearTeamPassTokenCache,
  compareTeamPassVersions,
  createTeamPassClient,
} from "../secrets/teampass-client.js";
import { clearTeamPassValueCache, createTeamPassProvider } from "../secrets/teampass-provider.js";
import type { SecretProviderVaultRuntimeConfig } from "../secrets/types.js";
import { backupInstanceKeysToTeamPass } from "../services/teampass-instance-key-backup.js";
import { teamPassUpgradeDescription, teamPassUpgradeOriginId } from "../services/teampass-vault-work.js";

/**
 * A simulated TeamPass 3 API: authorize, folder/listFolders, item/create,
 * item/get, item/update and item/delete, plus the login page and the GitHub
 * release used by the version check.
 */
function createFakeTeamPass(options: { installedVersion?: string; latestVersion?: string; escapeHtml?: boolean } = {}) {
  const state = {
    up: true,
    apiKey: "api-key-value",
    password: "service-password",
    nextId: 100,
    items: new Map<number, { id: number; label: string; pwd: string; description: string; id_tree: number }>(),
    calls: [] as string[],
    tokens: 0,
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetchImpl = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.hostname === "api.github.com") {
      return json(200, {
        tag_name: options.latestVersion ?? "3.2.4.7",
        html_url: "https://github.com/nilsteampassnet/TeamPass/releases/tag/x",
        body: "Changelog line",
        prerelease: false,
        draft: false,
        published_at: "2026-01-01T00:00:00Z",
      });
    }
    if (!state.up) throw new TypeError("fetch failed");
    if (url.pathname.endsWith("/index.php") && !url.pathname.includes("/api/")) {
      return new Response(`<link href="css/app.css?v=${options.installedVersion ?? "3.1.5.26"}">`, { status: 200 });
    }
    const route = url.pathname.split("/api/index.php/")[1] ?? "";
    state.calls.push(`${method} ${route}`);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (route === "authorize") {
      if (body.login !== "paperclip" || body.password !== state.password || body.apikey !== state.apiKey) {
        return json(401, { error: "Login failed." });
      }
      state.tokens++;
      return json(200, { token: `jwt-${state.tokens}` });
    }
    if (!String((init.headers as Record<string, string>)?.Authorization ?? "").startsWith("Bearer jwt-")) {
      return json(401, { error: "Access denied" });
    }
    switch (route) {
      case "folder/listFolders":
        return json(200, [
          { id: 1, title: "Companies", isVisible: false, childrens: [{ id: 7, title: "Acme", isVisible: true, childrens: [] }] },
        ]);
      case "item/create": {
        const id = state.nextId++;
        const pwd = options.escapeHtml ? String(body.password).replace(/&/g, "&amp;") : String(body.password);
        state.items.set(id, { id, label: body.label, pwd, description: body.description, id_tree: body.folder_id });
        // TeamPass 3.2.1+ answers 201 Created (with a Location header) on item creation.
        return json(201, { error: false, message: "Item added successfully", newId: id });
      }
      case "item/get": {
        const item = state.items.get(Number(url.searchParams.get("id")));
        return json(200, item ? [item] : []);
      }
      case "item/update": {
        const item = state.items.get(Number(body.id));
        if (!item) return json(404, { error: "Item not found" });
        if (body.password !== undefined) {
          item.pwd = options.escapeHtml ? String(body.password).replace(/&/g, "&amp;") : String(body.password);
        }
        if (body.description !== undefined) item.description = body.description;
        return json(200, { error: false });
      }
      case "item/delete":
        state.items.delete(Number(url.searchParams.get("id")));
        return json(200, { error: false });
      default:
        return json(404, { error: "unknown" });
    }
  };
  return { state, fetchImpl };
}

const API_KEY_SECRET_ID = "11111111-1111-4111-8111-111111111111";
const PASSWORD_SECRET_ID = "22222222-2222-4222-8222-222222222222";

function vault(
  state: { apiKey: string; password: string },
  config: Record<string, unknown> = {},
): SecretProviderVaultRuntimeConfig {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    provider: "teampass",
    status: "ready",
    config: {
      url: "https://pass.example.test",
      login: "paperclip",
      apiKeySecretId: API_KEY_SECRET_ID,
      passwordSecretId: PASSWORD_SECRET_ID,
      folderId: 7,
      cacheTtlSeconds: 60,
      ...config,
    },
    resolveCredentialSecret: async (secretId) => {
      if (secretId === API_KEY_SECRET_ID) return state.apiKey;
      if (secretId === PASSWORD_SECRET_ID) return state.password;
      throw new Error("unknown secret");
    },
  };
}

const context = { companyId: "company-1", secretId: "secret-1", secretKey: "GITHUB_TOKEN", secretName: "GitHub token", version: 1 };

describe("TeamPass vault", () => {
  beforeEach(() => {
    clearTeamPassTokenCache();
    clearTeamPassValueCache();
    clearTeamPassReleaseCache();
  });
  afterEach(() => {
    clearTeamPassTokenCache();
    clearTeamPassValueCache();
    clearTeamPassReleaseCache();
  });

  it("writes a new secret as a TeamPass item and keeps only the item id", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const prepared = await provider.createSecret({ value: "ghp_value", providerConfig: vault(fake.state), context });

    expect(prepared.externalRef).toBe("100");
    expect(JSON.stringify(prepared.material)).not.toContain("ghp_value");
    const item = fake.state.items.get(100)!;
    expect(item).toMatchObject({ label: "GitHub token", pwd: "ghp_value", id_tree: 7 });
    expect(item.description).toContain("GITHUB_TOKEN");
  });

  it("reads the value at runtime, caches it for the TTL and updates it on rotation", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const config = vault(fake.state);
    const prepared = await provider.createSecret({ value: "first", providerConfig: config, context });
    const resolve = () =>
      provider.resolveVersion({ material: prepared.material, externalRef: prepared.externalRef, providerConfig: config, context });

    expect(await resolve()).toBe("first");
    const reads = fake.state.calls.filter((call) => call === "GET item/get").length;
    expect(await resolve()).toBe("first");
    expect(fake.state.calls.filter((call) => call === "GET item/get").length).toBe(reads);

    const rotated = await provider.createVersion({
      value: "second",
      externalRef: prepared.externalRef,
      providerConfig: config,
      context: { ...context, version: 2 },
    });
    expect(rotated.externalRef).toBe("100");
    expect(fake.state.items.size).toBe(1);
    expect(await resolve()).toBe("second");
  });

  it("fails closed when TeamPass is down and the cache is off or expired", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const config = vault(fake.state, { cacheTtlSeconds: 0 });
    const prepared = await provider.createSecret({ value: "value", providerConfig: config, context });
    fake.state.up = false;
    await expect(
      provider.resolveVersion({ material: prepared.material, externalRef: prepared.externalRef, providerConfig: config, context }),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("stores values TeamPass would escape in base64 and reads them back unchanged", async () => {
    const fake = createFakeTeamPass({ escapeHtml: true });
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const config = vault(fake.state);
    const value = "a&b<c>\"d'";
    const prepared = await provider.createSecret({ value, providerConfig: config, context });
    expect((prepared.material as { encoding: string }).encoding).toBe("base64");
    clearTeamPassValueCache();
    expect(
      await provider.resolveVersion({ material: prepared.material, externalRef: prepared.externalRef, providerConfig: config, context }),
    ).toBe(value);
  });

  it("re-authorizes once when the token expires", async () => {
    const fake = createFakeTeamPass();
    const client = createTeamPassClient(
      { baseUrl: "https://pass.example.test", login: "paperclip", password: fake.state.password, apiKey: fake.state.apiKey },
      async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers.Authorization === "Bearer jwt-1") {
          return new Response(JSON.stringify({ error: "Expired token" }), { status: 401 });
        }
        return fake.fetchImpl(input, init);
      },
    );
    const folders = await client.listFolders();
    expect(folders).toEqual([{ id: 7, title: "Acme", path: "Companies / Acme", depth: 1 }]);
    expect(fake.state.tokens).toBe(2);
  });

  it("explains a refused login without echoing credentials", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const config = vault({ apiKey: "wrong-key", password: "wrong-password" });
    const health = await provider.healthCheck({ providerConfig: config });
    expect(health.status).toBe("error");
    expect(health.message).toMatch(/refused the login/);
    expect(JSON.stringify(health)).not.toContain("wrong-password");
  });

  it("lists folders by path for the vault form", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const preview = await provider.discoverProviderConfigs!({
      companyId: "company-1",
      providerConfig: vault(fake.state, { folderId: null }),
      query: null,
      nextToken: null,
      pageSize: 100,
    });
    expect(preview.candidates.map((candidate) => [candidate.displayName, (candidate.config as unknown as { folderId: number }).folderId]))
      .toEqual([["Companies / Acme", 7]]);
  });

  it("reports the installed version and a newer TeamPass release in the health check", async () => {
    const fake = createFakeTeamPass({ installedVersion: "3.1.5.26", latestVersion: "3.2.4.7" });
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const status = await provider.checkVersion(vault(fake.state));
    expect(status).toMatchObject({ installed: "3.1.5.26", updateAvailable: true, latest: { version: "3.2.4.7" } });
    const health = await provider.healthCheck({ providerConfig: vault(fake.state) });
    expect(health.status).toBe("warn");
    expect(health.message).toContain("3.2.4.7");
  });

  it("deletes only items Paperclip created when a write is rolled back", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const config = vault(fake.state);
    const prepared = await provider.createSecret({ value: "v", providerConfig: config, context });
    const rotated = await provider.createVersion({ value: "w", externalRef: prepared.externalRef, providerConfig: config, context });
    await provider.deleteOrArchive({ material: rotated.material, externalRef: rotated.externalRef, providerConfig: config, mode: "archive", context });
    expect(fake.state.items.has(100)).toBe(true);
    await provider.deleteOrArchive({ material: prepared.material, externalRef: prepared.externalRef, providerConfig: config, mode: "archive", context });
    expect(fake.state.items.has(100)).toBe(false);
  });

  it("backs up the instance keys as new items without leaking values in errors", async () => {
    const fake = createFakeTeamPass();
    const provider = createTeamPassProvider({ fetch: fake.fetchImpl });
    const result = await backupInstanceKeysToTeamPass(vault(fake.state), {
      provider,
      now: () => new Date("2026-12-09T10:00:00Z"),
      readers: [
        { key: "master.key", read: () => "bWFzdGVyLWtleS1ieXRlcw==", description: "master" },
        {
          key: "decision-signing.key",
          read: () => {
            throw new Error("missing key QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=");
          },
          description: "signing",
        },
      ],
    });
    expect(result.saved).toEqual([{ key: "master.key", itemId: 100, label: "Paperclip instance master.key (2026-12-09 10:00 UTC)" }]);
    expect(fake.state.items.get(100)?.pwd).toBe("bWFzdGVyLWtleS1ieXRlcw==");
    expect(result.failed[0].reason).not.toContain("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=");
  });

  it("names one upgrade task per vault and version, with steps and changelog", () => {
    expect(teamPassUpgradeOriginId("vault-1", "3.2.4.7")).toBe("teampass-version:vault-1:3.2.4.7");
    const description = teamPassUpgradeDescription({
      vaultName: "Company vault",
      url: "https://pass.example.test",
      installed: "3.1.5.26",
      latest: { version: "3.2.4.7", url: "https://example.test/release", notes: "Changelog line" },
    });
    expect(description).toContain("3.1.5.26");
    expect(description).toContain("## Upgrade steps");
    expect(description).toContain("Changelog line");
  });

  it("compares dotted versions", () => {
    expect(compareTeamPassVersions("3.2.4.7", "3.1.5.26")).toBeGreaterThan(0);
    expect(compareTeamPassVersions("3.1.5", "3.1.5.0")).toBe(0);
    expect(compareTeamPassVersions("3.1.5.9", "3.1.5.26")).toBeLessThan(0);
  });

  it("validates the vault config and normalizes the TeamPass address", () => {
    const parsed = teamPassProviderConfigSchema.parse({
      url: " https://pass.example.test/api/index.php/ ",
      login: "paperclip",
      apiKeySecretId: API_KEY_SECRET_ID,
      passwordSecretId: PASSWORD_SECRET_ID,
      folderId: "7",
    });
    expect(parsed.url).toBe("https://pass.example.test");
    expect(parsed.folderId).toBe(7);
    expect(() => teamPassProviderConfigSchema.parse({ ...parsed, url: "https://user:pw@pass.example.test" })).toThrow();
    expect(() => teamPassProviderConfigSchema.parse({ ...parsed, apiKey: "raw" })).toThrow();
  });
});
