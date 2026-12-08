import { describe, expect, it, vi } from "vitest";
import { JiraClient, JiraError, basicEndpoint } from "../src/jira-client.js";

describe("jira client read retries (#81)", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("retries a read (GET or the JQL search) that times out or gets a 5xx twice, then fails", async () => {
    const sleeps: number[] = [];
    const outcomes: Array<"timeout" | number> = ["timeout", 500];
    const fetch = vi.fn(async () => {
      const next = outcomes.shift();
      if (next === "timeout") throw new Error("http.fetch timed out after 30000ms");
      if (typeof next === "number") return new Response("boom", { status: next });
      return ok({ issues: [], isLast: true });
    });
    const client = new JiraClient(basicEndpoint("https://acme.atlassian.net", "a@b.c", "t"), fetch, [], async (ms) => { sleeps.push(ms); });
    await expect(client.searchPage("project = TMS", null)).resolves.toMatchObject({ issues: [] });
    expect(sleeps).toEqual([500, 1000]);

    outcomes.push(503, 503, 503);
    sleeps.length = 0;
    const error = await client.searchPage("project = TMS", null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraError);
    expect((error as JiraError).status).toBe(503);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("does not retry a write", async () => {
    const sleeps: number[] = [];
    const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    const client = new JiraClient(basicEndpoint("https://acme.atlassian.net", "a@b.c", "t"), fetch, [], async (ms) => { sleeps.push(ms); });
    await expect((client as unknown as { request: (m: string, p: string, b?: unknown) => Promise<unknown> })
      .request("PUT", "/rest/api/3/issue/1", { fields: {} })).rejects.toBeInstanceOf(JiraError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});
