import { randomUUID } from "node:crypto";
import { activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import {
  classifyTransientRunFailure,
  compareReadmissionOrder,
  MAX_TRANSIENT_READMISSIONS_PER_STREAK,
  readmitTransientFailures,
  TRANSIENT_FAILURE_READMITTED,
  TRANSIENT_FAILURE_READMITTED_ACTION,
  TRANSIENT_READMISSION_KEY_PREFIX,
} from "./transient-failure-readmission.js";

const run = (overrides: Partial<Parameters<typeof classifyTransientRunFailure>[0]>) =>
  ({ status: "failed", errorCode: null, error: null, resultJson: null, ...overrides });
const systemCancellation = (reason: string, source = "control_plane") => ({ cancellation: { source, expected: true,
  initiator: { type: "system" }, reason, recordedAt: new Date().toISOString() } });

describe("classifyTransientRunFailure (paperclip#211)", () => {
  it.each([
    ["ACP handshake timeout code", run({ status: "cancelled", errorCode: "acpx_handshake_timeout" }), "startup_handshake_timeout"],
    ["ACP handshake timeout text", run({ status: "cancelled", errorCode: "cancelled",
      error: "ACP startup handshake did not finish before the startup deadline" }), "startup_handshake_timeout"],
    ["agent lifecycle stop", run({ status: "cancelled", errorCode: "cancelled", error: "Agent lifecycle stop requested",
      resultJson: systemCancellation("Agent lifecycle stop requested") }), "agent_lifecycle_stop"],
    ["agent pause", run({ status: "cancelled", errorCode: "agent_paused", error: "Cancelled due to agent pause",
      resultJson: systemCancellation("Cancelled due to agent pause") }), "agent_pause"],
    ["provider limit wait", run({ status: "cancelled", errorCode: "provider_limit_wait" }), "provider_limit"],
    ["provider quota in an ACP turn", run({ errorCode: "acpx_turn_failed", error: "You exceeded your current quota" }), "provider_limit"],
    ["finalization deadline", run({ errorCode: "execution_finalization_deadline_exceeded" }), "finalization_deadline"],
    ["lost process without a code", run({ errorCode: null, error: null }), "process_lost"],
    ["lost process code", run({ errorCode: "process_lost", error: "Process lost" }), "process_lost"],
  ])("treats %s as transient", (_label, input, failureClass) => {
    expect(classifyTransientRunFailure(input)).toEqual({ transient: true, failureClass });
  });

  it("never readmits a run a board operator cancelled", () => {
    expect(classifyTransientRunFailure(run({ status: "cancelled", errorCode: "cancelled",
      resultJson: { cancellation: { source: "operator", expected: true, initiator: { type: "user", id: "u1" },
        reason: "Stopped by user", recordedAt: new Date().toISOString() } } })))
      .toEqual({ transient: false, reason: "operator_cancelled" });
    expect(classifyTransientRunFailure(run({ status: "cancelled", errorCode: "operator_interrupted" })))
      .toEqual({ transient: false, reason: "operator_cancelled" });
    // Even with a transient-looking text, a person's stop stays a person's decision.
    expect(classifyTransientRunFailure(run({ status: "cancelled", errorCode: "acpx_handshake_timeout",
      resultJson: { cancelledByActorType: "board" } }))).toEqual({ transient: false, reason: "operator_cancelled" });
  });

  it("leaves configuration_incomplete to its own credential flow (#160)", () => {
    expect(classifyTransientRunFailure(run({ errorCode: "configuration_incomplete", error: "Missing secret" })))
      .toEqual({ transient: false, reason: "configuration_incomplete" });
  });

  it("does not guess on unknown failures or unfinished runs", () => {
    expect(classifyTransientRunFailure(run({ errorCode: "adapter_failed", error: "boom" })))
      .toEqual({ transient: false, reason: "not_transient" });
    expect(classifyTransientRunFailure(run({ errorCode: null, error: "TypeError: undefined is not a function" })))
      .toEqual({ transient: false, reason: "not_transient" });
    expect(classifyTransientRunFailure(run({ errorCode: "acpx_turn_failed", error: "Model refused the tool call" })))
      .toEqual({ transient: false, reason: "not_transient" });
    expect(classifyTransientRunFailure(run({ status: "succeeded" }))).toEqual({ transient: false, reason: "not_a_failure" });
    expect(classifyTransientRunFailure(run({ status: "queued" }))).toEqual({ transient: false, reason: "not_a_failure" });
  });

  it("orders by priority, then age, then number", () => {
    const at = (iso: string) => new Date(iso);
    const rows = [
      { priority: "low", createdAt: at("2026-01-01"), issueNumber: 1 },
      { priority: "high", createdAt: at("2026-02-01"), issueNumber: 9 },
      { priority: "high", createdAt: at("2026-02-01"), issueNumber: 3 },
      { priority: "critical", createdAt: at("2026-03-01"), issueNumber: 7 },
      { priority: "high", createdAt: at("2026-01-15"), issueNumber: 20 },
    ].sort(compareReadmissionOrder);
    expect(rows.map(row => row.issueNumber)).toEqual([7, 20, 3, 9, 1]);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("readmitTransientFailures sweep (paperclip#211)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("transient-readmission-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function company() {
    const [row] = await db.insert(companies).values({ name: "Transient readmission",
      issuePrefix: `T${randomUUID().slice(0, 7)}` }).returning();
    return row;
  }

  async function agent(companyId: string, status: "idle" | "paused" = "idle") {
    const [row] = await db.insert(agents).values({ companyId, name: `Agent ${randomUUID().slice(0, 4)}`, status,
      lifecycleState: "ready", runtimeConfig: { heartbeat: { maxActiveIssues: 1 } } }).returning();
    return row;
  }

  async function parkedTask(companyId: string, agentId: string, options: {
    priority?: string; issueNumber?: number; createdAt?: Date;
    errorCode?: string | null; error?: string | null; status?: string; resultJson?: Record<string, unknown> | null;
  } = {}) {
    const [task] = await db.insert(issues).values({ companyId, title: "Parked after a transient failure", status: "blocked",
      assigneeAgentId: agentId, priority: options.priority ?? "medium", issueNumber: options.issueNumber ?? null,
      createdAt: options.createdAt ?? new Date(Date.now() - 20 * 24 * 60 * 60_000),
      blockedTransitionAt: new Date(Date.now() - 15 * 24 * 60 * 60_000) }).returning();
    const [failed] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: options.status ?? "cancelled",
      errorCode: options.errorCode === undefined ? "acpx_handshake_timeout" : options.errorCode,
      error: options.error === undefined ? "ACP startup handshake did not finish before the startup deadline" : options.error,
      resultJson: options.resultJson ?? null, responsibleUserId: "local-board",
      startedAt: new Date(Date.now() - 15 * 24 * 60 * 60_000 - 60_000), finishedAt: new Date(Date.now() - 15 * 24 * 60 * 60_000),
      contextSnapshot: { issueId: task.id } }).returning();
    return { task, failed };
  }

  const retries = (companyId: string) => db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "task_retry")));
  const readmissions = (companyId: string) => db.select().from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.action, TRANSIENT_FAILURE_READMITTED_ACTION)));

  it("waits while the agent is paused and readmits once it is available", async () => {
    const c = await company();
    const a = await agent(c.id, "paused");
    const { task, failed } = await parkedTask(c.id, a.id);
    const resume = vi.fn(async () => null);

    expect(await readmitTransientFailures(db, resume, { companyId: c.id })).toEqual({ readmitted: [] });
    expect(await retries(c.id)).toHaveLength(0);
    const [still] = await db.select().from(issues).where(eq(issues.id, task.id));
    expect(still.status).toBe("blocked");

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, a.id));
    expect(await readmitTransientFailures(db, resume, { companyId: c.id })).toEqual({ readmitted: [task.id] });
    const wakes = await retries(c.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: a.id, status: "deferred_issue_execution",
      idempotencyKey: `task-retry:${TRANSIENT_READMISSION_KEY_PREFIX}${failed.id}`, requestedByActorId: "local-board" });
    expect(wakes[0].payload).toMatchObject({ issueId: task.id,
      taskRetry: { sourceRunId: failed.id, initiatedBy: TRANSIENT_FAILURE_READMITTED } });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(c.id, wakes[0].id);
    const [entry] = await readmissions(c.id);
    expect(entry).toMatchObject({ entityId: task.id, actorType: "system" });
    expect(entry.details).toMatchObject({ failureClass: "startup_handshake_timeout", sourceRunId: failed.id, attempt: 1 });

    // The pending Retry dedupes the task: a later sweep enqueues nothing more.
    expect(await readmitTransientFailures(db, resume, { companyId: c.id })).toEqual({ readmitted: [] });
    expect(await retries(c.id)).toHaveLength(1);
  });

  it("readmits one task per agent per sweep, most urgent first", async () => {
    const c = await company();
    const a = await agent(c.id);
    const low = await parkedTask(c.id, a.id, { priority: "low", issueNumber: 1, createdAt: new Date("2026-01-01T00:00:00Z") });
    const high = await parkedTask(c.id, a.id, { priority: "high", issueNumber: 2, createdAt: new Date("2026-02-01T00:00:00Z"),
      status: "cancelled", errorCode: "agent_paused", error: "Cancelled due to agent pause" });

    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [high.task.id] });
    // The first readmission still holds the agent's only slot until it settles.
    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [] });
    expect(await retries(c.id)).toHaveLength(1);

    // The readmitted task finishes; the next sweep takes the waiting one.
    await db.update(agentWakeupRequests).set({ status: "finished", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.companyId, c.id));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, high.task.id));
    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [low.task.id] });
  });

  it("never readmits an operator cancel or configuration_incomplete", async () => {
    const c = await company();
    const a = await agent(c.id);
    await parkedTask(c.id, a.id, { status: "cancelled", errorCode: "cancelled", error: "Stopped by user",
      resultJson: { cancellation: { source: "operator", expected: true, initiator: { type: "user", id: "local-board" },
        reason: "Stopped by user", recordedAt: new Date().toISOString() } } });
    await parkedTask(c.id, a.id, { status: "failed", errorCode: "configuration_incomplete", error: "Missing secret" });

    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [] });
    expect(await retries(c.id)).toHaveLength(0);
    expect(await readmissions(c.id)).toHaveLength(0);
  });

  it("does not enqueue a second wake for a task that already has one", async () => {
    const c = await company();
    const a = await agent(c.id);
    const { task } = await parkedTask(c.id, a.id);
    await db.insert(agentWakeupRequests).values({ companyId: c.id, agentId: a.id, source: "automation",
      reason: "issue_continuation_needed", status: "queued", payload: { issueId: task.id } });

    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [] });
    expect(await retries(c.id)).toHaveLength(0);
  });

  it("does not readmit a task with an open blocker", async () => {
    const c = await company();
    const a = await agent(c.id);
    const { task } = await parkedTask(c.id, a.id);
    const [blocker] = await db.insert(issues).values({ companyId: c.id, title: "Blocker", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId: c.id, issueId: blocker.id, relatedIssueId: task.id, type: "blocks" });

    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [] });
  });

  it("stops after the per-streak cap", async () => {
    const c = await company();
    const a = await agent(c.id);
    const { task } = await parkedTask(c.id, a.id);
    for (let index = 0; index < MAX_TRANSIENT_READMISSIONS_PER_STREAK; index++) {
      await db.insert(activityLog).values({ companyId: c.id, actorType: "system", actorId: "transient-failure-readmission",
        action: TRANSIENT_FAILURE_READMITTED_ACTION, entityType: "issue", entityId: task.id,
        createdAt: new Date(Date.now() - (index + 1) * 60 * 60_000) });
    }
    expect(await readmitTransientFailures(db, null, { companyId: c.id })).toEqual({ readmitted: [] });
    expect(await retries(c.id)).toHaveLength(0);
  });
});
