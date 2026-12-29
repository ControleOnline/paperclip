import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, routines } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn() }) }));

import { readRoutineSlotHolderKey, recoverRoutineSlotConflict, releaseIdleRoutineExecutionSlots } from "../services/heartbeat/routine-execution-slot.ts";
import { recoverAgentsFromProviderLimitErrors } from "../services/provider-limit-recovery.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

describeEmbeddedPostgres("routine execution slot and provider limit recovery (ControleOnline #43)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-slot-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => {
    await db.update(issues).set({ executionRunId: null });
    await db.delete(heartbeatRuns);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(routines);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(agentPatch: Partial<typeof agents.$inferInsert> = {}) {
    companyId = randomUUID(); agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Slot", issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Tutorial Assistant", role: "engineer", status: "idle", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {}, ...agentPatch });
  }
  async function routineIssue(status: string, executionRunId: string | null = null) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title: status, status, assigneeAgentId: agentId,
      originKind: "routine_execution", originId: "routine-1", originFingerprint: "fp", executionRunId });
    return id;
  }
  async function run(status: string, extra: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, status, invocationSource: "assignment", ...extra });
    return id;
  }
  const release = (issueId: string, claimingRunId: string, live: string[] = []) => releaseIdleRoutineExecutionSlots(db, {
    companyId, issueId, claimingRunId, isLive: (id) => live.includes(id), isTerminal: (status) => TERMINAL.has(status ?? ""),
  });

  it("frees the slot held by a run that never started, so the routine task in progress can be claimed", async () => {
    await seed();
    const holderRun = await run("queued");
    const holder = await routineIssue("todo");
    await db.update(issues).set({ executionRunId: holderRun }).where(eq(issues.id, holder));
    const inProgress = await routineIssue("in_progress");
    const retry = await run("queued");

    expect(await release(inProgress, retry)).toEqual([{ issueId: holder, heldByRunId: holderRun, reason: "run_never_started" }]);
    const [row] = await db.select().from(issues).where(eq(issues.id, holder));
    expect(row!.executionRunId).toBeNull();
    // The bind that follows no longer violates the routine's unique slot.
    await db.update(issues).set({ executionRunId: retry }).where(eq(issues.id, inProgress));
  });

  it("frees a slot whose run ended past the grace period with no follow-up, and keeps it for recent, running, live or retried runs", async () => {
    await seed();
    const recent = await run("failed", { startedAt: new Date(), finishedAt: new Date() });
    const recentHolder = await routineIssue("todo");
    await db.update(issues).set({ executionRunId: recent }).where(eq(issues.id, recentHolder));
    expect(await release(await routineIssue("in_progress"), randomUUID())).toEqual([]);
    await db.update(issues).set({ status: "done", executionRunId: null }).where(eq(issues.id, recentHolder));

    const longAgo = new Date(Date.now() - 7 * 60 * 60_000);
    const ended = await run("failed", { startedAt: longAgo, finishedAt: longAgo });
    const endedHolder = await routineIssue("todo");
    await db.update(issues).set({ executionRunId: ended }).where(eq(issues.id, endedHolder));
    const claiming = await routineIssue("in_progress");
    expect((await release(claiming, randomUUID())).map((r) => r.reason)).toEqual(["run_ended"]);

    const failedWithRetry = await run("failed", { startedAt: new Date(), finishedAt: new Date() });
    await run("scheduled_retry", { retryOfRunId: failedWithRetry });
    await db.update(issues).set({ executionRunId: failedWithRetry }).where(eq(issues.id, endedHolder));
    expect(await release(claiming, randomUUID())).toEqual([]);

    const running = await run("running", { startedAt: new Date() });
    await db.update(issues).set({ executionRunId: running }).where(eq(issues.id, endedHolder));
    expect(await release(claiming, randomUUID())).toEqual([]);

    const queuedLive = await run("queued");
    await db.update(issues).set({ executionRunId: queuedLive }).where(eq(issues.id, endedHolder));
    expect(await release(claiming, randomUUID(), [queuedLive])).toEqual([]);
  });

  it("cancels for an archived routine, releases an orphaned slot, and otherwise waits on the holders (#43)", async () => {
    await seed();
    const [routine] = await db.insert(routines).values({ companyId, title: "Tutorial", status: "active" }).returning();
    const routineIssueFor = async (status: string) => {
      const id = randomUUID();
      await db.insert(issues).values({ id, companyId, title: status, status, assigneeAgentId: agentId,
        originKind: "routine_execution", originId: routine!.id, originFingerprint: "fp" });
      return id;
    };
    const recover = (issueId: string) => recoverRoutineSlotConflict(db, {
      companyId, issueId, claimingRunId: randomUUID(), isLive: () => false, isTerminal: (status) => TERMINAL.has(status ?? ""),
    });
    const holder = await routineIssueFor("in_progress");
    const holderRun = await run("running", { startedAt: new Date() });
    await db.update(issues).set({ executionRunId: holderRun }).where(eq(issues.id, holder));
    const claiming = await routineIssueFor("todo");

    const waiting = await recover(claiming);
    expect(waiting).toEqual({ action: "wait", holderKey: `${holder}:${holderRun}:running` });
    expect(await readRoutineSlotHolderKey(db, companyId, claiming)).toBe(waiting.action === "wait" ? waiting.holderKey : "");

    const neverStarted = await run("queued");
    await db.update(issues).set({ executionRunId: neverStarted }).where(eq(issues.id, holder));
    expect(await recover(claiming)).toEqual({ action: "released",
      released: [{ issueId: holder, heldByRunId: neverStarted, reason: "run_never_started" }] });
    expect(await readRoutineSlotHolderKey(db, companyId, claiming)).toBe("");

    await db.update(issues).set({ executionRunId: holderRun }).where(eq(issues.id, holder));
    await db.update(routines).set({ status: "archived" }).where(eq(routines.id, routine!.id));
    expect(await recover(claiming)).toEqual({ action: "cancel", reason: "its routine is archived" });
  });

  it("returns an agent left in error by a quota to idle once the limit passed, and leaves other errors", async () => {
    await seed({
      status: "error",
      errorReason: "You exceeded your current quota, please check your plan and billing details.",
      runtimeConfig: { modelFallback: { options: [{ model: "gemini-flash-latest" }], restoreAfterMinutes: 360 } },
      updatedAt: new Date("2026-12-06T16:05:00Z"),
    });
    const other = randomUUID();
    await db.insert(agents).values({ id: other, companyId, name: "Other", role: "engineer", status: "error", errorReason: "adapter crashed",
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {}, updatedAt: new Date("2026-12-06T16:05:00Z") });

    expect(await recoverAgentsFromProviderLimitErrors(db, new Date("2026-12-06T20:00:00Z"))).toEqual([]);
    const recovered = await recoverAgentsFromProviderLimitErrors(db, new Date("2026-12-06T22:10:00Z"));
    expect(recovered).toEqual([expect.objectContaining({ agentId, kind: "quota" })]);
    const rows = new Map((await db.select().from(agents)).map((row) => [row.id, row]));
    expect(rows.get(agentId)).toMatchObject({ status: "idle", errorReason: null });
    expect(rows.get(other)).toMatchObject({ status: "error" });
    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, agentId));
    expect(activity.map((row) => row.action)).toContain("agent.recovered_from_provider_limit");
  });

  it("returns an agent to idle when its error reason is generic but its failed run names the quota (#67)", async () => {
    await seed({ status: "error", errorReason: "Process exited with code 1", updatedAt: new Date("2026-12-06T16:05:00Z") });
    await run("failed", { errorCode: "adapter_failed", error: "Gemini: RESOURCE_EXHAUSTED, you exhausted your daily quota",
      createdAt: new Date("2026-12-06T16:04:00Z") });
    const recovered = await recoverAgentsFromProviderLimitErrors(db, new Date("2026-12-08T16:05:00Z"));
    expect(recovered).toEqual([expect.objectContaining({ agentId, kind: "quota" })]);
    expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({ status: "idle", errorReason: null });
  });

  it("returns an agent to idle when its last run was refused because the model fallback switched the adapter during startup (abc#532)", async () => {
    await seed({ status: "error", errorReason: "Agent adapter changed during startup; start a new turn with the updated agent.",
      adapterType: "opencode_local", updatedAt: new Date("2026-12-29T18:32:05Z") });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "documentation", status: "todo", assigneeAgentId: agentId });
    const failedRun = await run("failed", { errorCode: "setup_failed",
      error: "Agent adapter changed during startup; start a new turn with the updated agent.",
      runnerProfileJson: { adapterDispatch: { adapterType: "gemini_local" } }, contextSnapshot: { issueId },
      createdAt: new Date("2026-12-29T18:31:48Z") });
    const recovered = await recoverAgentsFromProviderLimitErrors(db, new Date("2026-12-29T18:33:00Z"));
    expect(recovered).toEqual([expect.objectContaining({ agentId, kind: "adapter_changed", issueId, previousRunId: failedRun })]);
    expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({ status: "idle", errorReason: null });
    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, agentId));
    expect(activity.map((row) => row.action)).toContain("agent.recovered_from_adapter_change");
  });

  it("returns an agent to idle when its last run failed on the adapter the model fallback already replaced (abc#532)", async () => {
    await seed({ status: "error", errorReason: "API key not valid", adapterType: "opencode_local",
      updatedAt: new Date("2026-12-29T18:32:05Z") });
    await run("failed", { errorCode: "acpx_auth_required", error: "400 API key not valid. Please pass a valid API key.",
      runnerProfileJson: { adapterDispatch: { adapterType: "gemini_local" } }, createdAt: new Date("2026-12-29T18:31:46Z") });
    const recovered = await recoverAgentsFromProviderLimitErrors(db, new Date("2026-12-29T18:33:00Z"));
    expect(recovered).toEqual([expect.objectContaining({ agentId, kind: "adapter_changed", issueId: null })]);
  });

  it("keeps an agent in error when its current adapter is the one that failed (abc#532, no retry loop)", async () => {
    await seed({ status: "error", errorReason: "API key not valid", adapterType: "opencode_local",
      updatedAt: new Date("2026-12-29T18:40:00Z") });
    await run("failed", { errorCode: "adapter_failed", error: "opencode: model not found",
      runnerProfileJson: { adapterDispatch: { adapterType: "opencode_local" } }, createdAt: new Date("2026-12-29T18:39:00Z") });
    expect(await recoverAgentsFromProviderLimitErrors(db, new Date("2026-12-29T18:45:00Z"))).toEqual([]);
    expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({ status: "error" });
  });
});
