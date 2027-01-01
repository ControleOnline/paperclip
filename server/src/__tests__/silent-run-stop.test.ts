import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createSilentRunStop, RUN_SILENCE_STOP_AFTER_MS, RUN_SILENCE_STOP_ERROR_CODE, RUN_SILENCE_STOP_FALLBACK_AFTER_MS } from "../services/heartbeat/silent-run-stop.js";

const externalDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("silent run stop (#305)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) { await applyPendingMigrations(externalDatabaseUrl); db = createDb(externalDatabaseUrl); }
    else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-silent-run-stop-");
      db = createDb(database.connectionString);
    }
  }, 30_000);
  afterAll(async () => { if (externalDatabaseUrl) await closeRegisteredClients(externalDatabaseUrl); await database?.cleanup(); }, 60_000);

  async function seed(runtimeConfig: Record<string, unknown> = {}) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Silent runs", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Documenter", role: "general", adapterType: "opencode_local",
      adapterConfig: {}, runtimeConfig });
    const run = async (lastOutputAt: Date, startedAt: Date) => {
      const [row] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", startedAt,
        lastOutputAt, lastOutputSeq: 2 }).returning({ id: heartbeatRuns.id });
      return row!.id;
    };
    return { companyId, run };
  }

  it("stops a run silent past the limit and leaves recent, snoozed or dismissed ones running", async () => {
    const { companyId, run } = await seed();
    const now = new Date("2026-12-21T20:50:00Z");
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
    const stuck = await run(minutesAgo(47), minutesAgo(48));
    const recent = await run(minutesAgo(10), minutesAgo(48));
    const snoozed = await run(minutesAgo(40), minutesAgo(41));

    const cancelRun = vi.fn(async (_runId: string, _reason: string, _options: unknown) => undefined);
    const buildRunOutputSilence = vi.fn(async (r: { id: string; lastOutputAt: Date | null }) => ({
      level: r.id === snoozed ? "snoozed" : "critical",
      silenceAgeMs: now.getTime() - (r.lastOutputAt?.getTime() ?? now.getTime()),
    }));
    const stop = createSilentRunStop(db, { buildRunOutputSilence, cancelRun });

    expect(await stop({ companyId }, now)).toEqual([stuck]);
    expect(cancelRun).toHaveBeenCalledTimes(1);
    expect(cancelRun).toHaveBeenCalledWith(stuck, expect.stringContaining("47 minutes without output"), expect.objectContaining({
      errorCode: RUN_SILENCE_STOP_ERROR_CODE,
      resultJson: expect.objectContaining({ cancelledByActorType: "system",
        outputSilenceTimeout: expect.objectContaining({ stopAfterMs: RUN_SILENCE_STOP_AFTER_MS }) }),
    }));
    // The recent run is not even a candidate.
    expect(buildRunOutputSilence.mock.calls.map(([r]) => r.id)).not.toContain(recent);
  });

  it("stops a silent run on a fallback option at the critical mark (agents-brain-community#722)", async () => {
    const now = new Date("2027-01-01T11:00:00Z");
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
    const onReserve = await seed({ modelFallbackState: { activeIndex: 0, switchedAt: minutesAgo(600).toISOString(),
      restoreAt: now.toISOString(), primary: { adapterType: "claude_local", adapterConfig: {} }, reason: "weekly limit" } });
    const onPrimary = await seed();
    const reserveRun = await onReserve.run(minutesAgo(20), minutesAgo(21));
    const primaryRun = await onPrimary.run(minutesAgo(20), minutesAgo(21));
    const cancelRun = vi.fn(async (_runId: string, _reason: string, _options: unknown) => undefined);
    const buildRunOutputSilence = vi.fn(async (r: { lastOutputAt: Date | null }) => ({
      level: "critical", silenceAgeMs: now.getTime() - (r.lastOutputAt?.getTime() ?? now.getTime()),
    }));
    const stop = createSilentRunStop(db, { buildRunOutputSilence, cancelRun });
    expect(await stop({ companyId: onPrimary.companyId }, now)).toEqual([]);
    expect(await stop({ companyId: onReserve.companyId }, now)).toEqual([reserveRun]);
    expect(cancelRun).toHaveBeenCalledWith(reserveRun, expect.stringContaining("20 minutes without output"), expect.objectContaining({
      resultJson: expect.objectContaining({ outputSilenceTimeout: expect.objectContaining({ stopAfterMs: RUN_SILENCE_STOP_FALLBACK_AFTER_MS }) }),
    }));
    expect(cancelRun.mock.calls.map(([id]) => id)).not.toContain(primaryRun);
  });
});
