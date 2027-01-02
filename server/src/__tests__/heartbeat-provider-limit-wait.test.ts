import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { advanceProviderQuotaMonitors, advanceStaleProviderLimitRetries, createProviderLimitWait } from "../services/heartbeat/provider-limit-wait.js";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { executionProjectionsForRuns } from "../services/execution-projection.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const providerLimitCancellation = vi.hoisted(() => ({ after: null as null | (() => Promise<unknown>) }));
vi.mock("../services/heartbeat/provider-limit-wait.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/heartbeat/provider-limit-wait.js")>();
  return {
    ...actual,
    createProviderLimitWait: (...[database, deps]: Parameters<typeof actual.createProviderLimitWait>) =>
      actual.createProviderLimitWait(database, {
        ...deps,
        setRunStatusIfRunning: async (...args) => {
          const result = await deps.setRunStatusIfRunning(...args);
          await providerLimitCancellation.after?.();
          return result;
        },
      }),
  };
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider limit wait tests: ${recoveryPostgresSupport.reason}`);

/**
 * An agent whose provider account is out of allowance must not start new work
 * that will fail the same way. The wake waits for the reported reset instead.
 */
describePostgres("heartbeat provider usage limit wait", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched = new Set<string>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-provider-limit-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-provider-limit-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.add(input.runId);
        // #91: a fallback option whose credential the provider rejects.
        if (input.config.model === "broken-model") {
          return { exitCode: 1, signal: null, timedOut: false, errorCode: "adapter_failed",
            errorMessage: "401 Invalid or expired credentials", resultJson: {} };
        }
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed(prior: Array<Partial<typeof heartbeatRuns.$inferInsert>>, agentValues: Partial<typeof agents.$inferInsert> = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `limit-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Limit user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Provider limit fixture", issuePrefix: `L${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Limited agent", adapterType, status: "idle", adapterConfig: {}, ...agentValues });
    await db.insert(issues).values({ id: issueId, companyId, title: "Triage the next alert", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    for (const values of prior) {
      await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation", triggerDetail: "system", ...values });
    }
    return { companyId, agentId, issueId };
  }

  async function wake(f: Awaited<ReturnType<typeof seed>>, manual = false) {
    const run = await heartbeat.wakeup(f.agentId, manual
      ? { source: "on_demand", triggerDetail: "manual", reason: "manual", payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } }
      : { source: "automation", triggerDetail: "system", reason: "issue_assigned", payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return finished;
  }

  const rateLimited = (minutesAgo: number, overrides: Record<string, unknown> = {}) => ({
    status: "failed",
    startedAt: new Date(Date.now() - (minutesAgo + 2) * 60_000),
    finishedAt: new Date(Date.now() - minutesAgo * 60_000),
    errorCode: "provider_session_open_rejected",
    resultJson: { providerFailure: { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup",
      category: "rate_limit", httpStatus: 429, retryability: "unknown",
      message: "API error: 429 This request would exceed your account's rate limit. Please try again later", ...overrides } },
  });

  it("defers new work until the reported reset instead of dispatching a doomed run", async () => {
    const limited = rateLimited(16);
    const f = await seed([limited]);
    const resetAt = new Date(limited.finishedAt.getTime() + 60 * 60_000);
    const finished = await wake(f);

    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({
      status: "cancelled",
      errorCode: "provider_limit_wait",
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: { resetAt: resetAt.toISOString(), resetReported: false, category: "rate_limit" },
      },
    });
    expect(finished.error).toContain(resetAt.toISOString());
    const successors = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, f.agentId));
    const retry = successors.find(run => run.status === "scheduled_retry");
    expect(retry).toMatchObject({ scheduledRetryReason: "ai_connection_pool_wait" });
    expect(retry!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(resetAt.getTime());
    expect(retry!.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime() + 5 * 60_000);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    expect(events.some(event => event.message?.includes("provider usage limit"))).toBe(true);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue.status).not.toBe("blocked");
    // The persisted projection names the wait and its reset.
    expect((await executionProjectionsForRuns(db, f.companyId, [retry!.id])).get(retry!.id)).toMatchObject({
      label: "Waiting for usage limit reset", phase: "retry_scheduled",
      nextAction: expect.stringContaining(retry!.scheduledRetryAt!.toISOString()),
    });

    // Nothing is dropped: the wait starts the work once the reset has passed.
    expect((await heartbeat.promoteDueScheduledRetries(new Date())).runIds).not.toContain(retry!.id);
    // Model the hour passing by moving the limit evidence back past its reset.
    await db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - 3 * 60 * 60_000), finishedAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(heartbeatRuns.errorCode, "provider_session_open_rejected"));
    expect((await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1))).runIds).toContain(retry!.id);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(dispatched.has(retry!.id)).toBe(true);
    const [resumed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry!.id));
    expect(resumed.status).toBe("succeeded");
  }, 60_000);

  // ControleOnline fork (#88): a weekly limit is one wait until its stated date.
  it("waits once until a weekly limit's stated reset instead of retrying every hour", async () => {
    const resetAt = new Date(Math.ceil((Date.now() + 5 * 24 * 60 * 60_000) / 60_000) * 60_000);
    const f = await seed([{
      status: "failed",
      startedAt: new Date(Date.now() - 12 * 60_000),
      finishedAt: new Date(Date.now() - 10 * 60_000),
      errorCode: "provider_quota",
      error: "You've hit your weekly limit · resets Dec 14, 12am (America/Sao_Paulo)",
      resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt.toISOString() },
    }]);
    const finished = await wake(f);

    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({
      status: "cancelled", errorCode: "provider_limit_wait",
      resultJson: { providerLimitWait: { resetAt: resetAt.toISOString(), resetReported: true } },
    });
    const retries = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
      .filter(run => run.status === "scheduled_retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(resetAt.getTime());
    expect(retries[0]!.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime() + 5 * 60_000);
    // An hour later the retry is still waiting for the weekly reset.
    expect((await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 2 * 60 * 60_000))).runIds)
      .not.toContain(retries[0]!.id);
  }, 60_000);

  // #97: a long limit with a model option left moves the agent to that option
  // and restarts the work on it, instead of waiting an hour in a loop.
  it("moves an agent with a model option left to it instead of waiting out a long limit", async () => {
    const quota = { ...rateLimited(5), errorCode: "provider_quota", resultJson: {} };
    const f = await seed([quota], {
      adapterConfig: { model: "primary-model" },
      runtimeConfig: { modelFallback: { options: [{ model: "fallback-model" }] } },
    });
    const finished = await wake(f);
    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait",
      resultJson: { modelFallback: { to: `${adapterType}/fallback-model` } } });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent.adapterConfig).toMatchObject({ model: "fallback-model" });
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallbackState).toMatchObject({ activeIndex: 0 });
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, finished.id));
    expect(retry).toMatchObject({ status: "scheduled_retry" });
    expect(retry.scheduledRetryAt!.getTime()).toBeLessThan(Date.now() + 60_000);

    // The retry runs on the new option: the old model's limit no longer holds it.
    expect((await heartbeat.promoteDueScheduledRetries(new Date(retry.scheduledRetryAt!.getTime() + 1))).runIds).toContain(retry.id);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(dispatched.has(retry.id)).toBe(true);
  }, 60_000);

  // #91: an option that answers 401 moves the agent to the next option; it
  // does not leave the agent in error with its work piling up as queued runs.
  it("moves an agent past a fallback option whose credential is rejected", async () => {
    const primary = { adapterType, adapterConfig: { model: "primary-model" } };
    const f = await seed([], {
      adapterConfig: { model: "broken-model" },
      runtimeConfig: {
        modelFallback: { options: [{ model: "broken-model" }, { model: "fallback-model" }] },
        modelFallbackState: { activeIndex: 0, primary, switchedAt: new Date().toISOString(),
          restoreAt: new Date(Date.now() + 60 * 60_000).toISOString(), reason: "quota" },
      },
    });
    const failed = await wake(f);
    expect(failed).toMatchObject({ status: "failed" });
    let [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent.status).toBe("idle");
    expect(agent.adapterConfig).toMatchObject({ model: "fallback-model" });
    expect((agent.runtimeConfig as Record<string, unknown>).modelFallbackState).toMatchObject({ activeIndex: 1 });

    // Its one retry runs on the next option instead of failing again.
    const pending = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    expect(pending.filter(run => run.status === "queued")).toHaveLength(0);
    const retry = pending.find(run => run.status === "scheduled_retry");
    expect(retry).toBeDefined();
    await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    expect(runs.filter(run => run.status === "succeeded").length).toBeGreaterThanOrEqual(1);
    expect(runs.filter(run => run.status === "failed")).toHaveLength(1);
    expect(runs.filter(run => run.status === "queued")).toHaveLength(0);
    [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent.status).toBe("idle");
  }, 60_000);

  it("keeps the task lock for its retry when recovery sweeps the task right after the cancellation", async () => {
    const f = await seed([rateLimited(16)]);
    const sweeps: Array<Awaited<ReturnType<typeof heartbeat.sweepStaleIssueLocks>>> = [];
    providerLimitCancellation.after = async () => {
      sweeps.push(await heartbeat.sweepStaleIssueLocks({ companyId: f.companyId, issueId: f.issueId }));
    };
    try {
      const finished = await wake(f);
      expect(finished).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
      expect(sweeps).toEqual([expect.objectContaining({ cleared: 0 })]);
      const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, finished.id));
      expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait" });
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue.executionRunId).toBe(retry.id);
    } finally {
      providerLimitCancellation.after = null;
    }
  }, 60_000);

  it("releases the task when its retry cannot be scheduled, even if diagnostics fail", async () => {
    const f = await seed([rateLimited(16)]);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system", contextSnapshot: { issueId: f.issueId } }).returning();
    const deps = {
      setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: { ...run, status: "cancelled" } })),
      setWakeupStatus: vi.fn(async () => { throw new Error("wakeup write failed"); }),
      appendRunEvent: vi.fn(async () => { throw new Error("event write failed"); }),
      scheduleBoundedRetryForRun: vi.fn(async () => { throw new Error("retry write failed"); }),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
    };
    const { deferRunForProviderLimit } = createProviderLimitWait(db, deps as never);
    await expect(deferRunForProviderLimit(run, agent, { resumingAdmittedRun: false, conversation: false })).resolves.toBe(true);
    expect(deps.scheduleBoundedRetryForRun).toHaveBeenCalledTimes(2);
    expect(deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(deps.finalizeAgentStatus).toHaveBeenCalledOnce();

    // A scheduled retry keeps the task lock for its successor.
    deps.scheduleBoundedRetryForRun.mockReset().mockResolvedValue({ outcome: "scheduled" } as never);
    deps.releaseIssueExecutionAndPromote.mockClear();
    await expect(deferRunForProviderLimit(run, agent, { resumingAdmittedRun: false, conversation: false })).resolves.toBe(true);
    expect(deps.releaseIssueExecutionAndPromote).not.toHaveBeenCalled();
  });

  it("recovers a wait whose retry was lost to a crash after its cancellation committed", async () => {
    const f = await seed([]);
    const [lost] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "cancelled",
      invocationSource: "automation", triggerDetail: "system", issueId: f.issueId, scopeKind: "issue",
      startedAt: new Date(Date.now() - 10 * 60_000), finishedAt: new Date(Date.now() - 9 * 60_000), errorCode: "provider_limit_wait",
      resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } },
      contextSnapshot: { issueId: f.issueId } }).returning();
    await db.update(issues).set({ status: "in_progress", executionRunId: lost.id, executionLockedAt: new Date(Date.now() - 9 * 60_000) })
      .where(eq(issues.id, f.issueId));
    await heartbeat.sweepStaleIssueLocks();
    await heartbeat.reconcileStrandedAssignedIssues();
    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    // Existing stranded-work recovery gives the wake a bounded successor; the gate re-checks the limit when it runs.
    expect(runs.find(run => run.id !== lost.id)).toMatchObject({ status: "scheduled_retry", retryOfRunId: lost.id });
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ status: "in_progress", executionRunId: null });
  }, 60_000);

  it("still dispatches a manual run, and work after a later success or an expired reset", async () => {
    const manual = await seed([rateLimited(16)]);
    expect(dispatched.has((await wake(manual, true)).id)).toBe(true);

    const recovered = await seed([rateLimited(30), {
      status: "succeeded", startedAt: new Date(Date.now() - 10 * 60_000), finishedAt: new Date(Date.now() - 9 * 60_000),
    }]);
    expect(dispatched.has((await wake(recovered)).id)).toBe(true);

    const expired = await seed([rateLimited(90)]);
    expect(dispatched.has((await wake(expired)).id)).toBe(true);

    const unrelated = await seed([{ ...rateLimited(5), resultJson: { providerFailure: {
      schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "unknown",
      retryability: "unknown", message: "ACP agent reported a terminal limit failure." } } }]);
    expect(dispatched.has((await wake(unrelated)).id)).toBe(true);
  }, 60_000);

  // ControleOnline fork (#156): an operator moved the agent to another adapter.
  it("does not hold work for a limit another adapter reported", async () => {
    const other = await seed([{ ...rateLimited(5), runnerProfileJson: { adapterDispatch: { adapterType: "gemini_local" } } }]);
    expect(dispatched.has((await wake(other)).id)).toBe(true);

    const same = await seed([{ ...rateLimited(5), runnerProfileJson: { adapterDispatch: { adapterType } } }]);
    const held = await wake(same);
    expect(dispatched.has(held.id)).toBe(false);
    expect(held).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
  }, 60_000);

  // ControleOnline fork (#158): a wait scheduled before the agent moved to another adapter.
  it("brings forward a scheduled wait retry once the limit belongs to another adapter", async () => {
    const stale = await seed([{ ...rateLimited(5), runnerProfileJson: { adapterDispatch: { adapterType } } }]);
    const held = await wake(stale);
    expect(held).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    const kept = await seed([{ ...rateLimited(5), runnerProfileJson: { adapterDispatch: { adapterType } } }]);
    expect(await wake(kept)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    // The limit that holds the first wait turns out to belong to another adapter.
    const sourceRunId = String((held.resultJson as { providerLimitWait: { sourceRunId: string } }).providerLimitWait.sourceRunId);
    await db.update(heartbeatRuns).set({ runnerProfileJson: { adapterDispatch: { adapterType: "gemini_local" } } })
      .where(eq(heartbeatRuns.id, sourceRunId));

    const now = new Date();
    const advanced = await advanceStaleProviderLimitRetries(db, {}, now);
    const retryOf = async (agentId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .find(run => run.retryOfRunId != null && run.scheduledRetryReason === "ai_connection_pool_wait")!;
    const staleRetry = await retryOf(stale.agentId);
    const keptRetry = await retryOf(kept.agentId);
    expect(advanced).toContain(staleRetry.id);
    expect(advanced).not.toContain(keptRetry.id);
    expect(staleRetry.scheduledRetryAt!.getTime()).toBe(now.getTime());
    expect(keptRetry.scheduledRetryAt!.getTime()).toBeGreaterThan(now.getTime() + 30 * 60_000);
    // Idempotent: nothing is left to bring forward.
    expect(await advanceStaleProviderLimitRetries(db, { companyId: stale.companyId }, now)).toEqual([]);
  }, 60_000);

  // ControleOnline fork: the provider accepted work again after the limit (for
  // example a manual run after a re-login), so the old reset no longer holds.
  it("brings forward a scheduled wait retry once a later run of the agent succeeded", async () => {
    const restored = await seed([rateLimited(5)]);
    expect(await wake(restored)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    const kept = await seed([rateLimited(5)]);
    expect(await wake(kept)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    await db.insert(heartbeatRuns).values({
      companyId: restored.companyId, agentId: restored.agentId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "succeeded", startedAt: new Date(Date.now() - 30_000), finishedAt: new Date(),
    });

    const now = new Date(Date.now() + 1_000);
    const advanced = await advanceStaleProviderLimitRetries(db, {}, now);
    const retryOf = async (agentId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .find(run => run.retryOfRunId != null && run.scheduledRetryReason === "ai_connection_pool_wait")!;
    const restoredRetry = await retryOf(restored.agentId);
    const keptRetry = await retryOf(kept.agentId);
    expect(advanced).toContain(restoredRetry.id);
    expect(advanced).not.toContain(keptRetry.id);
    expect(restoredRetry.scheduledRetryAt!.getTime()).toBe(now.getTime());
    expect(keptRetry.scheduledRetryAt!.getTime()).toBeGreaterThan(now.getTime() + 30 * 60_000);
  }, 60_000);

  // ControleOnline fork (#312): the recovery monitor scheduled the task's retry
  // for the weekly reset, but the limit moved the agent to its fallback model.
  // The retry runs now, on the fallback, instead of on the reset date.
  it("brings forward a provider quota recovery retry once the agent moved to its fallback model", async () => {
    const weekly = new Date(Date.now() + 3 * 24 * 60 * 60_000);
    const quotaFailure = (minutesAgo: number) => ({
      status: "failed", errorCode: "provider_quota",
      startedAt: new Date(Date.now() - (minutesAgo + 2) * 60_000), finishedAt: new Date(Date.now() - minutesAgo * 60_000),
      error: "You've hit your weekly limit · resets Dec 25, 8am (America/Sao_Paulo)",
      resultJson: { providerQuotaRetryNotBefore: weekly.toISOString() },
    });
    const fallbackState = (switchedAt: Date) => ({
      modelFallback: { options: [{ model: "reserve-model" }] },
      modelFallbackState: {
        activeIndex: 0, primary: { adapterType, adapterConfig: {} }, switchedAt: switchedAt.toISOString(),
        restoreAt: weekly.toISOString(), reason: "weekly limit",
      },
    });
    const scheduleRecoveryRetry = async (f: Awaited<ReturnType<typeof seed>>) => {
      const [failed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
      const [retry] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
        status: "scheduled_retry", retryOfRunId: failed!.id, scheduledRetryAt: weekly, scheduledRetryAttempt: 1,
        scheduledRetryReason: "provider_quota_recovery",
        contextSnapshot: { issueId: f.issueId, wakeReason: "provider_quota_recovery" },
      }).returning();
      return retry!;
    };
    const moved = await seed([quotaFailure(5)], {
      adapterConfig: { model: "reserve-model" }, runtimeConfig: fallbackState(new Date(Date.now() - 4 * 60_000)),
    });
    const movedRetry = await scheduleRecoveryRetry(moved);
    // Moved to the fallback before this run, which then hit the fallback's own limit: it waits.
    const stillLimited = await seed([quotaFailure(5)], {
      adapterConfig: { model: "reserve-model" }, runtimeConfig: fallbackState(new Date(Date.now() - 60 * 60_000)),
    });
    const stillLimitedRetry = await scheduleRecoveryRetry(stillLimited);

    const now = new Date();
    const advanced = await advanceStaleProviderLimitRetries(db, {}, now);
    expect(advanced).toContain(movedRetry.id);
    expect(advanced).not.toContain(stillLimitedRetry.id);
    const [movedAfter] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, movedRetry.id));
    const [keptAfter] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, stillLimitedRetry.id));
    expect(movedAfter!.scheduledRetryAt!.getTime() - now.getTime()).toBeLessThan(60_000);
    expect(keptAfter!.scheduledRetryAt!.getTime()).toBe(weekly.getTime());
  }, 60_000);

  // ControleOnline fork: agents on one adapter share the provider account, so a
  // later answered run of another agent there ends this agent's old limit.
  it("dispatches work once another agent on the same adapter got an answer after the limit", async () => {
    const limited = await seed([rateLimited(30)]);
    const otherAgent = randomUUID();
    await db.insert(agents).values({ id: otherAgent, companyId: limited.companyId, name: "Sibling", adapterType, status: "idle", adapterConfig: {} });
    await db.insert(heartbeatRuns).values({ companyId: limited.companyId, agentId: otherAgent, invocationSource: "automation",
      triggerDetail: "system", status: "succeeded", startedAt: new Date(Date.now() - 5 * 60_000), finishedAt: new Date(Date.now() - 4 * 60_000) });
    expect(dispatched.has((await wake(limited)).id)).toBe(true);

    const alone = await seed([rateLimited(30)]);
    const foreign = randomUUID();
    await db.insert(agents).values({ id: foreign, companyId: alone.companyId, name: "Other adapter", adapterType: "process", status: "idle", adapterConfig: {} });
    await db.insert(heartbeatRuns).values({ companyId: alone.companyId, agentId: foreign, invocationSource: "automation",
      triggerDetail: "system", status: "succeeded", startedAt: new Date(Date.now() - 5 * 60_000), finishedAt: new Date(Date.now() - 4 * 60_000) });
    expect(await wake(alone)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
  }, 60_000);

  // ControleOnline fork: a run the task flow cancelled still shows the provider
  // accepted work when it produced output, so the old limit no longer holds.
  it("dispatches work and brings retries forward after a later run with provider output", async () => {
    const answered = { status: "cancelled", errorCode: "cancelled", startedAt: new Date(Date.now() - 4 * 60_000),
      finishedAt: new Date(Date.now() - 3 * 60_000), resultJson: { usage: { inputTokens: 2, outputTokens: 823 } } };
    const recovered = await seed([rateLimited(30), answered]);
    expect(dispatched.has((await wake(recovered)).id)).toBe(true);

    const silent = await seed([rateLimited(30), { ...answered, resultJson: { usage: { inputTokens: 2, outputTokens: 0 } } }]);
    expect(await wake(silent)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });

    const parked = await seed([rateLimited(5)]);
    expect(await wake(parked)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    await db.insert(heartbeatRuns).values({ companyId: parked.companyId, agentId: parked.agentId, invocationSource: "on_demand",
      triggerDetail: "manual", ...answered, startedAt: new Date(Date.now() - 30_000), finishedAt: new Date() });
    const now = new Date(Date.now() + 1_000);
    const advanced = await advanceStaleProviderLimitRetries(db, { companyId: parked.companyId }, now);
    const retry = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, parked.agentId)))
      .find(run => run.retryOfRunId != null && run.scheduledRetryReason === "ai_connection_pool_wait")!;
    expect(advanced).toContain(retry.id);
  }, 60_000);

  // ControleOnline fork (#110): the issue quota monitor waited for the old reset
  // even after the provider answered again, so the task sat until a manual Retry.
  it("brings an issue quota monitor forward once the provider answered after the limit", async () => {
    const park = async () => {
      const f = await seed([]);
      const [source] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
        invocationSource: "automation", triggerDetail: "system", issueId: f.issueId, ...rateLimited(5) }).returning();
      const nextCheckAt = new Date(Date.now() + 6 * 60 * 60_000);
      await db.update(issues).set({
        status: "in_progress", monitorNextCheckAt: nextCheckAt,
        executionPolicy: { monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: source.id,
          nextCheckAt: nextCheckAt.toISOString() } },
      }).where(eq(issues.id, f.issueId));
      return { ...f, nextCheckAt };
    };
    const restored = await park();
    const kept = await park();
    await db.insert(heartbeatRuns).values({ companyId: restored.companyId, agentId: restored.agentId,
      invocationSource: "on_demand", triggerDetail: "manual", status: "succeeded",
      startedAt: new Date(Date.now() - 30_000), finishedAt: new Date() });

    const now = new Date(Date.now() + 1_000);
    const advanced = await advanceProviderQuotaMonitors(db, {}, now);
    expect(advanced).toContain(restored.issueId);
    expect(advanced).not.toContain(kept.issueId);
    const [restoredIssue] = await db.select().from(issues).where(eq(issues.id, restored.issueId));
    const [keptIssue] = await db.select().from(issues).where(eq(issues.id, kept.issueId));
    expect(restoredIssue.monitorNextCheckAt!.getTime()).toBe(now.getTime());
    expect(keptIssue.monitorNextCheckAt!.getTime()).toBe(kept.nextCheckAt.getTime());
    // Idempotent: a monitor already due is not touched again.
    expect(await advanceProviderQuotaMonitors(db, { companyId: restored.companyId }, now)).toEqual([]);
  }, 60_000);
});
