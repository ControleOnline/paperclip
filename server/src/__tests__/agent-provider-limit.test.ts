import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentProviderLimits, deriveAgentProviderLimit } from "../services/agent-provider-limit.js";
import { agentProviderLimitCooldown } from "../services/native-runtime/native-startup-retry.js";

const now = new Date("2026-12-06T12:00:00Z");
const agentRow = (runtimeConfig: Record<string, unknown> = {}) => ({
  id: "agent-1",
  companyId: "company-1",
  adapterType: "gemini_local",
  adapterConfig: { model: "gemini-flash-lite-latest" },
  runtimeConfig,
});
const cooldown = {
  resetAt: new Date("2026-12-06T15:12:00Z"),
  resetReported: true,
  category: "quota_exhausted",
  sourceRunId: "run-1",
  observedAt: new Date("2026-12-06T11:00:00Z"),
};
const fallbackState = (switchedAt: string) => ({
  activeIndex: 0,
  primary: { adapterType: "gemini_local", adapterConfig: { model: "gemini-pro" } },
  switchedAt,
  restoreAt: "2026-12-06T13:00:00Z",
  reason: "daily quota",
});

describe("deriveAgentProviderLimit", () => {
  it("reports the provider reset while new work waits for it", () => {
    expect(deriveAgentProviderLimit(agentRow(), cooldown, now)).toEqual({
      kind: "provider_limit",
      resetAt: "2026-12-06T15:12:00.000Z",
      reported: true,
      category: "quota_exhausted",
      since: "2026-12-06T11:00:00.000Z",
      activeModel: null,
      primaryModel: null,
      reason: null,
    });
  });

  it("reports the primary model return for an agent that moved to a fallback after the limit", () => {
    const limit = deriveAgentProviderLimit(
      agentRow({ modelFallbackState: fallbackState("2026-12-06T11:01:00Z") }),
      cooldown,
      now,
    );
    expect(limit).toMatchObject({
      kind: "model_fallback",
      resetAt: "2026-12-06T13:00:00.000Z",
      since: "2026-12-06T11:01:00Z",
      activeModel: "gemini_local/gemini-flash-lite-latest",
      primaryModel: "gemini_local/gemini-pro",
      reason: "daily quota",
    });
  });

  it("keeps the provider limit when the fallback switch is older than the limit", () => {
    const limit = deriveAgentProviderLimit(
      agentRow({ modelFallbackState: fallbackState("2026-12-06T10:00:00Z") }),
      cooldown,
      now,
    );
    expect(limit?.kind).toBe("provider_limit");
  });

  it("ignores the limit for router-bound agents and a fallback whose restore time passed", () => {
    expect(deriveAgentProviderLimit(agentRow({ aiConnection: { mode: "router" } }), cooldown, now)).toBeNull();
    expect(deriveAgentProviderLimit(
      agentRow({ modelFallbackState: fallbackState("2026-12-06T10:00:00Z") }),
      null,
      new Date("2026-12-06T14:00:00Z"),
    )).toBeNull();
  });
});

const externalDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("agentProviderLimits", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) { await applyPendingMigrations(externalDatabaseUrl); db = createDb(externalDatabaseUrl); }
    else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-agent-provider-limit-");
      db = createDb(database.connectionString);
    }
  }, 120_000);
  afterAll(async () => { if (externalDatabaseUrl) await closeRegisteredClients(externalDatabaseUrl); await database?.cleanup(); }, 60_000);

  it("reads every agent of a company in one pass and matches the per-agent evidence", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Limit tests", issuePrefix: companyId.slice(0, 8) });
    const [limited, recovered, idle] = await db.insert(agents).values(["Limited", "Recovered", "Idle"].map((name) => ({
      companyId, name, role: "qa", adapterType: "gemini_local", adapterConfig: { model: "gemini-pro" }, runtimeConfig: {},
    }))).returning();
    const clock = Date.now();
    const at = (minutesAgo: number) => new Date(clock - minutesAgo * 60_000);
    const resetAt = new Date(clock + 192 * 60_000).toISOString();
    const run = (agentId: string, minutesAgo: number, values: Record<string, unknown>) => ({
      companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      startedAt: at(minutesAgo + 1), finishedAt: at(minutesAgo), ...values,
    });
    await db.insert(heartbeatRuns).values([
      run(limited!.id, 30, { status: "succeeded" }),
      run(limited!.id, 10, {
        status: "failed", errorCode: "provider_quota",
        resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt },
      }),
      run(recovered!.id, 20, {
        status: "failed", errorCode: "provider_quota",
        resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt },
      }),
      run(recovered!.id, 5, { status: "succeeded" }),
    ] as never);

    const limits = await agentProviderLimits(db, companyId, [limited!, recovered!, idle!], new Date(clock));
    expect(limits.get(limited!.id)).toMatchObject({
      kind: "provider_limit", resetAt, reported: true, category: "quota_exhausted",
    });
    expect(limits.get(recovered!.id)).toBeNull();
    expect(limits.get(idle!.id)).toBeNull();

    const single = await agentProviderLimitCooldown(db, { companyId, agentId: limited!.id, now: new Date(clock) });
    expect(single?.resetAt.toISOString()).toBe(resetAt);
    expect(limits.get(limited!.id)?.since).toBe(single?.observedAt.toISOString());
  });

  it("skips agents of another company", async () => {
    const limits = await agentProviderLimits(db, randomUUID(), [agentRow()], now);
    expect(limits.size).toBe(0);
  });
});
