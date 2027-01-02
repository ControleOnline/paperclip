import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  applyModelFallbackAfterFailure, hasNextModelOption, isBrokenOptionFailure, modelSwitchedSince, restoreDueModelFallbacks,
  restorePrimaryModelIfDue, runPredatesAdapterChange,
  shouldSwitchModelAfterFailure,
} from "../services/model-fallback.js";

describe("model fallback trigger", () => {
  it.each([
    ["[API Error: You have exhausted your daily quota on this model.]", null, null],
    ["Your credit balance is too low to access the API", null, null],
    ["HTTP 402 Payment Required", null, null],
    ["The model grok-5 does not exist or you do not have access to it", null, null],
    ["", "model_not_found", null],
    // Claude Code with a model it cannot use (an option that names another provider's model).
    ["ACP agent reported a terminal request failure.\nThere's an issue with the selected model (gemini-3.8-flash). It may not exist or you may not have access to it.", "acpx_turn_failed", null],
    ["Claude usage limit reached", "provider_quota", "provider_quota"],
    // Weekly/session limit of the ACP/Claude adapter, with or without a provider_quota code.
    ["ACP agent reported a terminal limit failure.\nYou've hit your weekly limit · resets 8am (America/Sao_Paulo)", null, null],
    ["You've hit your session limit · resets 3pm", "acpx_turn_failed", null],
    ["ACP agent reported a terminal limit failure.", null, null],
    // The model is overloaded or unavailable.
    ["API Error: 529 Overloaded", null, null],
    ["503 Service Unavailable: the model is temporarily unavailable", null, null],
    // #15: Google appends a seconds-long retry hint even to a daily quota.
    ["Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 250, model: gemini-flash-latest (quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier). Please retry in 23.6s.", null, "transient_upstream"],
    ["You have exhausted your daily quota on this model. Please retry in 41s.", null, null],
    // #97: the Gemini message for an exhausted (daily) quota.
    ["You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.", null, null],
  ])("switches on %j (code %s)", (errorMessage, errorCode, errorFamily) => {
    expect(shouldSwitchModelAfterFailure({ errorMessage, errorCode, errorFamily })).toBe(true);
  });

  it.each([
    ["429 Too Many Requests: rate limit of 15 requests per minute exceeded", null, "transient_upstream"],
    ["Quota exceeded for metric: generate_content tokens per minute (TPM)", null, "provider_quota"],
    ["You have exhausted your capacity on this model. Your quota will reset after 12s.", null, "provider_quota"],
    ["Gemini exited with code 1", "adapter_failed", null],
  ])("does not switch on %j", (errorMessage, errorCode, errorFamily) => {
    expect(shouldSwitchModelAfterFailure({ errorMessage, errorCode, errorFamily })).toBe(false);
  });

  it.each([
    ["401 Invalid or expired credentials", "adapter_failed", true],
    // #305: Google answers an invalid key with HTTP 400, not 401.
    ['{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}', "acpx_turn_failed", true],
    ["Error: spawn grok ENOENT", null, true],
    [null, "grok_auth_required", true],
    ["You have exhausted your daily quota on this model.", "provider_quota", false],
    ["Request timed out", "adapter_failed", false],
    ["ACP agent reported a terminal request failure.\nThere's an issue with the selected model (gemini-3.8-flash). It may not exist or you may not have access to it.", "acpx_turn_failed", true],
  ])("treats %j (code %s) as a broken option: %s", (errorMessage, errorCode, broken) => {
    expect(isBrokenOptionFailure({ errorMessage, errorCode })).toBe(broken);
  });
});

const externalDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("model fallback on an agent", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) { await applyPendingMigrations(externalDatabaseUrl); db = createDb(externalDatabaseUrl); }
    else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-model-fallback-");
      db = createDb(database.connectionString);
    }
  }, 30_000);
  afterAll(async () => { if (externalDatabaseUrl) await closeRegisteredClients(externalDatabaseUrl); await database?.cleanup(); }, 60_000);

  async function seed(runtimeConfig: Record<string, unknown>) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Fallback tests", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "QA", role: "qa", adapterType: "gemini_local",
      adapterConfig: { model: "gemini-flash-latest", cwd: "/work" }, runtimeConfig });
    const load = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
    return { companyId, agentId, load };
  }
  const quota = { errorCode: "provider_quota", errorFamily: "provider_quota",
    errorMessage: "[API Error: You have exhausted your daily quota on this model.]" };

  it("restores an agent that is running when the restore time passes (agents-brain-community#722)", async () => {
    const { agentId, load } = await seed({ modelFallback: { restoreAfterMinutes: 30, options: [{ model: "gemini-flash-lite-latest" }] } });
    const t0 = new Date("2026-12-05T12:00:00Z");
    await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...quota, now: t0 });
    const reserveRunStartedAt = new Date(Date.now() - 1000);
    await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));
    expect(await restoreDueModelFallbacks(db, new Date(t0.getTime() + 31 * 60_000))).toBe(1);
    const agent = await load();
    expect(agent.adapterConfig).toEqual({ model: "gemini-flash-latest", cwd: "/work" });
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallbackState).toBeUndefined();
    // The reserve run still going started before the restore: its failure is not about the primary.
    expect(await runPredatesAdapterChange(db, agentId, reserveRunStartedAt)).toBe(true);
    expect(await runPredatesAdapterChange(db, agentId, new Date(Date.now() + 60_000))).toBe(false);
  });

  it("walks the ordered options on long limits and returns to the primary model when due", async () => {
    const { load } = await seed({ modelFallback: { restoreAfterMinutes: 30, options: [
      { model: "gemini-flash-lite-latest" },
      { adapterType: "claude_local", model: "claude-haiku-4-5", adapterConfig: { timeoutSec: 600 } },
    ] } });
    const t0 = new Date("2026-12-05T12:00:00Z");

    const first = await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...quota, now: t0 });
    expect(first?.label).toBe("gemini_local/gemini-flash-lite-latest");
    let agent = await load();
    expect(agent.adapterType).toBe("gemini_local");
    expect(agent.adapterConfig).toEqual({ model: "gemini-flash-lite-latest", cwd: "/work" });
    expect(modelSwitchedSince(agent, new Date(t0.getTime() - 1000))).toBe(true);

    // A per-minute limit keeps the current option.
    expect(await applyModelFallbackAfterFailure(db, { agent, runId: randomUUID(),
      errorFamily: "transient_upstream", errorMessage: "rate limit: 15 requests per minute", now: t0 })).toBeNull();

    const second = await applyModelFallbackAfterFailure(db, { agent, runId: randomUUID(), ...quota, now: t0 });
    expect(second?.label).toBe("claude_local/claude-haiku-4-5");
    agent = await load();
    expect(agent.adapterType).toBe("claude_local");
    expect(agent.adapterConfig).toEqual({ cwd: "/work", timeoutSec: 600, model: "claude-haiku-4-5" });

    // No option left: the agent stays where it is.
    expect(await applyModelFallbackAfterFailure(db, { agent, runId: randomUUID(), ...quota, now: t0 })).toBeNull();

    expect(await restorePrimaryModelIfDue(db, agent, new Date(t0.getTime() + 29 * 60_000))).toBe(false);
    expect(await restorePrimaryModelIfDue(db, agent, new Date(t0.getTime() + 31 * 60_000))).toBe(true);
    agent = await load();
    expect(agent.adapterType).toBe("gemini_local");
    expect(agent.adapterConfig).toEqual({ model: "gemini-flash-latest", cwd: "/work" });
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallbackState).toBeUndefined();
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallback).toBeDefined();
  });

  it("switches on a failure already classified as a long limit, whatever its wording (#97)", async () => {
    const { load } = await seed({ modelFallback: { options: [{ model: "gemini-flash-lite-latest" }] } });
    const failure = { errorCode: "provider_quota", errorFamily: "provider_quota",
      errorMessage: "You exceeded your current quota, please check your plan and billing details. Please retry in 30s." };
    expect(shouldSwitchModelAfterFailure(failure)).toBe(false);
    const switched = await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...failure, longLimit: true });
    expect(switched?.label).toBe("gemini_local/gemini-flash-lite-latest");
  });

  it("leaves options that cannot run and waits on the primary once none is left (#91)", async () => {
    const options = [{ adapterType: "grok_local", model: "grok-4" }, { adapterType: "codex_local", model: "llama" }];
    const { load } = await seed({ modelFallback: { restoreAfterMinutes: 60, options } });
    const t0 = new Date();
    const denied = { errorCode: "adapter_failed", errorMessage: "401 Invalid or expired credentials" };
    // A credential failure of the primary model moves it to the first option.
    expect((await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...denied, now: t0 }))?.label)
      .toBe("grok_local/grok-4");
    expect((await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...denied, now: t0 }))?.label)
      .toBe("codex_local/llama");
    const back = await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(),
      errorCode: "codex_auth_required", errorMessage: "Not logged in", now: t0 });
    expect(back).toMatchObject({ label: "gemini_local/gemini-flash-latest", restored: true });
    let agent = await load();
    expect(agent.adapterType).toBe("gemini_local");
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallbackState).toBeUndefined();

    // The primary's limit now waits instead of cycling through the broken options.
    expect(hasNextModelOption(agent, t0)).toBe(false);
    expect(await applyModelFallbackAfterFailure(db, { agent, runId: randomUUID(), ...quota, now: t0 })).toBeNull();
    expect(hasNextModelOption(agent, new Date(t0.getTime() + 61 * 60_000))).toBe(true);

    // An edited option list is tried again.
    await db.update(agents).set({ runtimeConfig: { ...(agent.runtimeConfig as Record<string, unknown>),
      modelFallback: { options: [{ model: "gemini-flash-lite-latest" }] } } }).where(eq(agents.id, agent.id));
    agent = await load();
    expect(hasNextModelOption(agent, t0)).toBe(true);
  });

  it("stays on the fallback until a weekly reset, unless another agent on the account succeeds (#313)", async () => {
    const { companyId, load } = await seed({ modelFallback: { restoreAfterMinutes: 360,
      options: [{ model: "gemini-flash-lite-latest" }] } });
    const peerId = randomUUID();
    await db.insert(agents).values({ id: peerId, companyId, name: "Dev", role: "engineer", adapterType: "gemini_local",
      adapterConfig: { model: "gemini-flash-latest" }, runtimeConfig: {} });
    const t0 = new Date("2026-12-21T07:57:00Z");
    const resetAt = new Date("2026-12-25T11:00:00Z");
    await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...quota,
      errorMessage: "You've hit your weekly limit · resets Dec 25, 8am (America/Sao_Paulo)", resetAt, now: t0 });
    let agent = await load();
    expect((agent.runtimeConfig as { modelFallbackState?: { restoreAt?: string } }).modelFallbackState?.restoreAt)
      .toBe(resetAt.toISOString());

    // Six hours later the weekly limit still holds: no return to the primary.
    const sixHours = new Date(t0.getTime() + 6 * 60 * 60_000 + 60_000);
    expect(await restorePrimaryModelIfDue(db, agent, sixHours)).toBe(false);
    expect(await restoreDueModelFallbacks(db, sixHours)).toBe(0);

    // A peer run admitted before the switch does not prove the allowance is back.
    await db.insert(heartbeatRuns).values({ companyId, agentId: peerId, status: "succeeded",
      startedAt: new Date(t0.getTime() - 60_000), finishedAt: new Date(t0.getTime() + 60_000) });
    expect(await restorePrimaryModelIfDue(db, await load(), sixHours)).toBe(false);

    // A peer on the primary adapter succeeds after the switch: the allowance is back.
    await db.insert(heartbeatRuns).values({ companyId, agentId: peerId, status: "succeeded",
      startedAt: new Date(t0.getTime() + 2 * 60 * 60_000), finishedAt: new Date(t0.getTime() + 2 * 60 * 60_000 + 60_000) });
    expect(await restoreDueModelFallbacks(db, sixHours)).toBe(1);
    agent = await load();
    expect(agent.adapterConfig).toEqual({ model: "gemini-flash-latest", cwd: "/work" });
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallbackState).toBeUndefined();
  });

  it("ignores peer runs made on the peer's own fallback once the peer is restored (#313)", async () => {
    const policy = { restoreAfterMinutes: 360, options: [{ model: "gemini-flash-lite-latest" }] };
    const { companyId, load } = await seed({ modelFallback: policy });
    const peerId = randomUUID();
    await db.insert(agents).values({ id: peerId, companyId, name: "Dev", role: "engineer", adapterType: "gemini_local",
      adapterConfig: { model: "gemini-flash-latest" }, runtimeConfig: { modelFallback: policy } });
    const loadPeer = async () => (await db.select().from(agents).where(eq(agents.id, peerId)))[0]!;
    const t0 = new Date("2026-12-21T07:57:00Z");
    const resetAt = new Date("2026-12-25T11:00:00Z");
    await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...quota,
      errorMessage: "You've hit your weekly limit · resets Dec 25, 8am (America/Sao_Paulo)", resetAt, now: t0 });

    // The peer falls back too, without a parseable reset: it returns after 6 h.
    const t1 = new Date(t0.getTime() + 60_000);
    await applyModelFallbackAfterFailure(db, { agent: await loadPeer(), runId: randomUUID(), ...quota, now: t1 });
    expect((await loadPeer()).adapterConfig).toMatchObject({ model: "gemini-flash-lite-latest" });
    // The peer succeeds on its fallback model, not on the exhausted primary.
    await db.insert(heartbeatRuns).values({ companyId, agentId: peerId, status: "succeeded",
      startedAt: new Date(t0.getTime() + 2 * 60 * 60_000), finishedAt: new Date(t0.getTime() + 2 * 60 * 60_000 + 60_000) });
    const sixHours = new Date(t1.getTime() + 6 * 60 * 60_000 + 60_000);
    expect(await restoreDueModelFallbacks(db, sixHours)).toBe(1);
    expect((await loadPeer()).adapterConfig).toMatchObject({ model: "gemini-flash-latest" });

    // That run predates the peer's restore, so it does not prove the primary allowance is back.
    expect(await restoreDueModelFallbacks(db, sixHours)).toBe(0);
    expect(await restorePrimaryModelIfDue(db, await load(), sixHours)).toBe(false);
    expect((await load()).adapterConfig).toMatchObject({ model: "gemini-flash-lite-latest" });

    // A run the peer starts on the primary after its restore is proof.
    const later = new Date(Date.now() + 60_000);
    await db.insert(heartbeatRuns).values({ companyId, agentId: peerId, status: "succeeded",
      startedAt: later, finishedAt: new Date(later.getTime() + 60_000) });
    expect(await restorePrimaryModelIfDue(db, await load(), new Date(later.getTime() + 2 * 60_000))).toBe(true);
  });

  it("leaves an agent without a fallback list unchanged", async () => {
    const { load } = await seed({});
    expect(await applyModelFallbackAfterFailure(db, { agent: await load(), runId: randomUUID(), ...quota })).toBeNull();
    expect((await load()).adapterConfig).toEqual({ model: "gemini-flash-latest", cwd: "/work" });
  });
});
