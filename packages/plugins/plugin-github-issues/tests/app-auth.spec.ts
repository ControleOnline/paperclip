import { createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSecretCache, createAppJwt, createGitHubClient, resolveInstallationToken } from "../src/auth.js";
import { parseConfig } from "../src/config.js";
import { GitHubClient } from "../src/github-client.js";

// The plugin signs in as the GitHub App installed on the organization, so its
// reads and writes use the App's own rate limit instead of a user's.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function config(extra: Record<string, unknown> = {}) {
  return parseConfig({
    enabled: true,
    owner: "acme",
    authMode: "app",
    appId: "12345",
    appPrivateKey: { type: "secret_ref", secretId: "secret-app-key" },
    routing: { deliveryAgent: "dev" },
    ...extra,
  });
}

function fakeGitHub(expiresAt: string) {
  const calls: Array<{ method: string; url: string; auth: string }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const auth = String((init?.headers as Record<string, string>).Authorization);
    calls.push({ method, url, auth });
    if (url.endsWith("/app")) return Response.json({ slug: "acme-bot" });
    if (url.endsWith("/orgs/acme/installation")) return Response.json({ id: 777 });
    if (url.endsWith("/app/installations/777/access_tokens") && method === "POST") return Response.json({ token: `ghs_${calls.length}`, expires_at: expiresAt }, { status: 201 });
    return new Response("not found", { status: 404 });
  });
  return { calls, fetchImpl };
}

describe("GitHub App auth", () => {
  beforeEach(() => clearSecretCache());

  it("validates the app settings", () => {
    expect(config().errors).toEqual([]);
    expect(config({ appId: "" }).errors.join()).toContain("appId");
    expect(config({ appPrivateKey: undefined }).errors.join()).toContain("appPrivateKey");
    expect(config({ appId: 12345 }).config.app.appId).toBe("12345");
  });

  it("signs an RS256 App JWT that GitHub can verify", () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const jwt = createAppJwt("12345", pem, now);
    const [h, p, sig] = jwt.split(".");
    const verify = createVerify("RSA-SHA256");
    verify.update(`${h}.${p}`);
    expect(verify.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(payload.iss).toBe("12345");
    expect(payload.iat).toBe(now / 1000 - 60);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
  });

  it("accepts a key stored on one line with literal \\n", () => {
    expect(() => createAppJwt("1", pem.replace(/\n/g, "\\n"))).not.toThrow();
  });

  it("finds the installation, exchanges a token and reuses it until close to expiry", async () => {
    let t = Date.UTC(2026, 11, 18, 12, 0, 0);
    const resolve = vi.fn(async () => pem);
    const ctx = { secrets: { resolve } } as never;
    const gh = fakeGitHub(new Date(t + 60 * 60_000).toISOString());
    const cfg = config().config;

    const first = await resolveInstallationToken(ctx, "co-1", cfg, gh.fetchImpl, () => t);
    expect(first.login).toBe("acme-bot[bot]");
    expect(gh.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /app",
      "GET /orgs/acme/installation",
      "POST /app/installations/777/access_tokens",
    ]);
    expect(gh.calls[0].auth).toMatch(/^Bearer ey/);

    t += 30 * 60_000;
    expect((await resolveInstallationToken(ctx, "co-1", cfg, gh.fetchImpl, () => t)).token).toBe(first.token);
    expect(gh.calls).toHaveLength(3);

    t += 26 * 60_000; // inside the 5-minute refresh margin
    const renewed = await resolveInstallationToken(ctx, "co-1", cfg, gh.fetchImpl, () => t);
    expect(renewed.token).not.toBe(first.token);
    expect(gh.calls).toHaveLength(6);
  });

  it("uses a configured installation ID without looking it up", async () => {
    const ctx = { secrets: { resolve: async () => pem } } as never;
    const gh = fakeGitHub(new Date(Date.now() + 3_600_000).toISOString());
    await resolveInstallationToken(ctx, "co-1", config({ appInstallationId: "777" }).config, gh.fetchImpl);
    expect(gh.calls.some((c) => c.url.endsWith("/orgs/acme/installation"))).toBe(false);
  });

  it("builds a client that acts as the App bot without calling GET /user", async () => {
    const ctx = { secrets: { resolve: async () => pem }, connections: {} } as never;
    const gh = fakeGitHub(new Date(Date.now() + 3_600_000).toISOString());
    const client = await createGitHubClient(ctx, "co-1", config().config, gh.fetchImpl);
    expect(await client.viewerLogin()).toBe("acme-bot[bot]");
    expect(gh.calls.some((c) => c.url.endsWith("/user"))).toBe(false);
  });

  it("reports a missing installation as an auth error", async () => {
    const ctx = { secrets: { resolve: async () => pem } } as never;
    const fetchImpl = vi.fn(async (url: string) => (url.endsWith("/app") ? Response.json({ slug: "x" }) : new Response("", { status: 404 })));
    await expect(resolveInstallationToken(ctx, "co-1", config().config, fetchImpl)).rejects.toMatchObject({ category: "provider_auth" });
  });
  // agents-brain-community#589: the hourly sync failed with 401 halfway because
  // the client kept the installation token it was built with.
  describe("installation token during a long sync", () => {
    afterEach(() => vi.useRealTimers());

    function repoGitHub(rejected: Set<string>) {
      let minted = 0;
      const calls: Array<{ method: string; path: string; auth: string }> = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const auth = String((init?.headers as Record<string, string>).Authorization);
        const path = new URL(url).pathname;
        calls.push({ method, path, auth });
        if (path === "/app") return Response.json({ slug: "acme-bot" });
        if (path === "/orgs/acme/installation") return Response.json({ id: 777 });
        if (path === "/app/installations/777/access_tokens") {
          minted += 1;
          return Response.json({ token: `ghs_${minted}`, expires_at: new Date(Date.now() + 60 * 60_000).toISOString() }, { status: 201 });
        }
        if (rejected.has(auth.replace("Bearer ", ""))) return new Response("Bad credentials", { status: 401 });
        if (path === "/repos/acme/web/issues/1") return Response.json({ id: 1, number: 1 });
        if (path === "/graphql") return Response.json({ data: { ok: true } });
        return new Response("not found", { status: 404 });
      });
      return { calls, fetchImpl, tokensUsed: () => calls.filter((c) => !c.path.startsWith("/app") && !c.path.startsWith("/orgs")).map((c) => c.auth) };
    }

    it("renews the token mid-sync instead of reusing the one it started with", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.UTC(2026, 11, 21, 18, 0, 0));
      const ctx = { secrets: { resolve: async () => pem }, connections: {} } as never;
      const gh = repoGitHub(new Set());
      const client = await createGitHubClient(ctx, "co-1", config().config, gh.fetchImpl);
      await client.getIssue("acme/web", 1);
      vi.setSystemTime(Date.UTC(2026, 11, 21, 18, 56, 0)); // inside the refresh margin
      await client.getIssue("acme/web", 1);
      expect(gh.tokensUsed()).toEqual(["Bearer ghs_1", "Bearer ghs_2"]);
    });

    it("retries a 401 once with a newly exchanged token, for reads and GraphQL writes", async () => {
      const rejected = new Set(["ghs_1"]);
      const ctx = { secrets: { resolve: async () => pem }, connections: {} } as never;
      const gh = repoGitHub(rejected);
      const client = await createGitHubClient(ctx, "co-1", config().config, gh.fetchImpl);
      expect(await client.getIssue("acme/web", 1)).toMatchObject({ number: 1 });
      expect(await client.graphql("mutation { x }", {})).toEqual({ ok: true });
      expect(gh.tokensUsed()).toEqual(["Bearer ghs_1", "Bearer ghs_2", "Bearer ghs_2"]);
    });

    it("gives up after one renewal when GitHub keeps refusing", async () => {
      const ctx = { secrets: { resolve: async () => pem }, connections: {} } as never;
      const gh = repoGitHub(new Set(["ghs_1", "ghs_2", "ghs_3"]));
      const client = await createGitHubClient(ctx, "co-1", config().config, gh.fetchImpl);
      await expect(client.getIssue("acme/web", 1)).rejects.toMatchObject({ category: "provider_auth", status: 401 });
      expect(gh.tokensUsed()).toEqual(["Bearer ghs_1", "Bearer ghs_2"]);
    });

    it("does not retry a 401 for a fixed token", async () => {
      const fetchImpl = vi.fn(async () => new Response("Bad credentials", { status: 401 }));
      const client = new GitHubClient("https://api.github.test", "pat", fetchImpl, async () => {});
      await expect(client.getIssue("acme/web", 1)).rejects.toMatchObject({ category: "provider_auth" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
