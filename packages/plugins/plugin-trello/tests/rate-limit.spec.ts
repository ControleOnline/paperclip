import { describe, expect, it } from "vitest";
import { RateLimiter, TOKEN_LIMIT, TOKEN_WINDOW_MS, TrelloClient, TrelloError } from "../src/trello-client.js";
import { BOARD, FakeTrello } from "./fake-trello.js";

function fakeClock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
  };
}

describe("rate limits", () => {
  it("stays under the Trello limit of 100 requests per 10 seconds per token", () => {
    expect(TOKEN_LIMIT).toBeLessThan(100);
    expect(TOKEN_WINDOW_MS).toBe(10_000);
  });

  it("waits for the window when the limit is reached", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(3, 1000, clock);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 7 }, () => limiter.acquire().then(() => starts.push(clock.now()))));
    expect(starts).toEqual([0, 0, 0, 1000, 1000, 1000, 2000]);
  });

  it("retries after a 429 and then fails with provider_rate_limited", async () => {
    const fake = new FakeTrello(() => new Date("2026-12-04T12:00:00Z"));
    const clock = fakeClock();
    const client = new TrelloClient({ apiKey: "k", apiToken: "t", fetch: fake.fetch, limiter: new RateLimiter(100, 1000, clock), sleep: clock.sleep });

    fake.failures = [{ status: 429, headers: { "retry-after": "2" } }];
    await expect(client.getLists(BOARD)).resolves.toHaveLength(6);
    expect(clock.sleeps).toContain(2000);

    fake.failures = [{ status: 429 }, { status: 429 }, { status: 429 }];
    const error = await client.getLists(BOARD).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrelloError);
    expect((error as TrelloError).category).toBe("provider_rate_limited");
  });

  it("retries a read that times out or gets a 5xx, then fails only after the retries (#81)", async () => {
    const fake = new FakeTrello(() => new Date("2026-12-04T12:00:00Z"));
    const clock = fakeClock();
    let timeouts = 0;
    const fetch: typeof fake.fetch = async (url, init) => {
      if (timeouts > 0) {
        timeouts -= 1;
        throw new Error("http.fetch timed out after 30000ms");
      }
      return fake.fetch(url, init);
    };
    const client = new TrelloClient({ apiKey: "k", apiToken: "t", fetch, limiter: new RateLimiter(100, 1000, clock), sleep: clock.sleep });

    timeouts = 2;
    await expect(client.getLists(BOARD)).resolves.toHaveLength(6);
    expect(clock.sleeps).toEqual([500, 1000]);

    clock.sleeps.length = 0;
    fake.failures = [{ status: 503 }];
    await expect(client.getOpenCards(BOARD)).resolves.toBeInstanceOf(Array);
    expect(clock.sleeps).toEqual([500]);

    clock.sleeps.length = 0;
    timeouts = 3;
    const error = await client.getLists(BOARD).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrelloError);
    expect((error as TrelloError).message).toMatch(/timed out/);
    expect(clock.sleeps).toEqual([500, 1000]);
  });

  it("does not retry a write that fails (#81)", async () => {
    const fake = new FakeTrello(() => new Date("2026-12-04T12:00:00Z"));
    const clock = fakeClock();
    const client = new TrelloClient({ apiKey: "k", apiToken: "t", fetch: fake.fetch, limiter: new RateLimiter(100, 1000, clock), sleep: clock.sleep });
    fake.failures = [{ status: 503 }];
    await expect(client.addComment("card-x", "hi")).rejects.toBeInstanceOf(TrelloError);
    expect(clock.sleeps).toEqual([]);
  });

  it("reports rejected credentials as provider_auth", async () => {
    const fake = new FakeTrello(() => new Date());
    fake.failures = [{ status: 401 }];
    const client = new TrelloClient({ apiKey: "k", apiToken: "t", fetch: fake.fetch, limiter: new RateLimiter(100, 1000, fakeClock()) });
    const error = await client.getLists(BOARD).catch((e: unknown) => e);
    expect((error as TrelloError).category).toBe("provider_auth");
  });
});
