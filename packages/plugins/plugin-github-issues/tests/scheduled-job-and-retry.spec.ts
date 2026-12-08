import { describe, expect, it, vi } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { GitHubClient, GitHubError } from "../src/github-client.js";
import { SYNC_JOB_KEY } from "../src/manifest.js";
import { COMPANY, createEnv } from "./env.js";

const OTHER_COMPANY = "co-unconfigured";

describe("scheduled github-sync job (#81)", () => {
  it("reads the config only of the companies the host hands the job, with no error logged", async () => {
    const env = await createEnv();
    env.harness.seed({ companies: [{ id: OTHER_COMPANY, name: "Lave-Go" } as never] });
    const original = env.harness.ctx.config.get.bind(env.harness.ctx.config);
    const configGet = vi.spyOn(env.harness.ctx.config, "get").mockImplementation(async (companyId?: string) => {
      if (companyId !== COMPANY) throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED,
        message: 'Plugin "x" is not allowed to perform "config.get": company context is required' });
      return original(companyId);
    });
    const list = vi.spyOn(env.harness.ctx.companies, "list");
    env.fake.addIssue({ number: 1, title: "Scheduled import", labels: ["paperclip"] });

    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule", companyIds: [COMPANY] });

    expect(list).not.toHaveBeenCalled();
    expect(configGet.mock.calls.map(([companyId]) => companyId)).not.toContain(OTHER_COMPANY);
    expect(configGet.mock.calls.every(([companyId]) => companyId === COMPANY)).toBe(true);
    expect(await env.issues()).toHaveLength(1);
    expect(env.harness.logs.filter((l) => l.level === "error")).toEqual([]);
  });
});

describe("github client read retries (#81)", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("retries a read that times out or gets a 5xx twice, then fails", async () => {
    const sleeps: number[] = [];
    const outcomes: Array<"timeout" | number> = ["timeout", 502];
    const fetch = vi.fn(async () => {
      const next = outcomes.shift();
      if (next === "timeout") throw new Error("http.fetch timed out after 30000ms");
      if (typeof next === "number") return new Response("bad gateway", { status: next });
      return ok({ login: "paperclip" });
    });
    const client = new GitHubClient("https://api.github.test", "token", fetch, async (ms) => { sleeps.push(ms); });
    await expect((client as unknown as { request: (m: string, p: string) => Promise<unknown> }).request("GET", "/user"))
      .resolves.toEqual({ login: "paperclip" });
    expect(sleeps).toEqual([500, 1000]);

    outcomes.push(503, 503, 503);
    sleeps.length = 0;
    const error = await (client as unknown as { request: (m: string, p: string) => Promise<unknown> }).request("GET", "/user")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as GitHubError).status).toBe(503);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("does not retry a write", async () => {
    const sleeps: number[] = [];
    const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    const client = new GitHubClient("https://api.github.test", "token", fetch, async (ms) => { sleeps.push(ms); });
    await expect((client as unknown as { request: (m: string, p: string, b?: unknown) => Promise<unknown> })
      .request("POST", "/repos/o/r/issues/1/comments", { body: "x" })).rejects.toBeInstanceOf(GitHubError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});
