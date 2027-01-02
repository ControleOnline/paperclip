import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn() }) }));

import { heartbeatService } from "../services/heartbeat.ts";
import { issueService } from "../services/issues.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const BLOCKING_ADAPTER = "active_issue_limit_blocking_test";

// Each run stays open until the test releases it, so concurrency is observable.
let releaseRuns: () => void = () => undefined;
let runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });

describeEmbeddedPostgres("heartbeat maxActiveIssues (ControleOnline #17)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-active-issue-limit-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: BLOCKING_ADAPTER,
      execute: async () => {
        await runsReleased;
        return { exitCode: 0, signal: null, timedOut: false, summary: "done" };
      },
      testEnvironment: async () => ({ adapterType: BLOCKING_ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 300_000);

  afterEach(async () => {
    releaseRuns();
    // Queued runs stay held by the limit; free the agent so they can drain.
    await db.update(issues).set({ status: "done" });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    for (const table of [costEvents, activityLog, environmentLeases, issueComments, heartbeatRunEvents]) await db.delete(table);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companySkills);
    await db.delete(companies);
  }, 120_000);

  afterAll(async () => {
    unregisterServerAdapter(BLOCKING_ADAPTER);
    await tempDb?.cleanup();
  });

  it("wakes one of three assigned issues at a time and refuses a second in_progress", async () => {
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Limit", issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "limit-owner",
    });
    await db.insert(authUsers).values({ id: "limit-owner", name: "Owner", email: "limit-owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "limit-owner", status: "active", membershipRole: "owner" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Developer", role: "engineer", status: "idle", adapterType: BLOCKING_ADAPTER, adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1, maxActiveIssues: 1 } }, permissions: {},
    });
    const issueIds = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of issueIds.entries()) {
      await db.insert(issues).values({ id, companyId, title: `Task ${index + 1}`, status: "todo", assigneeAgentId: agentId });
    }

    // Every assigned issue is woken at once, as an import or a reassignment does.
    await Promise.all(issueIds.map((issueId) => heartbeat.wakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, requestedByActorType: "system",
      contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_assigned" },
    })));

    const started = () => db.select({ id: heartbeatRuns.id, issueId: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running")));
    await expect.poll(async () => (await started()).length, { timeout: 30_000, interval: 100 }).toBe(1);
    const [running] = await started();
    const activeIssueId = String((running!.issueId as Record<string, unknown>).issueId);

    // The agent takes its task; a second one cannot become active meanwhile.
    const service = issueService(db);
    await db.update(issues).set({ status: "in_progress", startedAt: new Date() }).where(eq(issues.id, activeIssueId));
    const otherIssueId = issueIds.find((id) => id !== activeIssueId)!;
    await expect(service.update(otherIssueId, { status: "in_progress", actorAgentId: agentId }))
      .rejects.toMatchObject({ status: 409 });

    // The current run ends with its task still in_progress but no run left for it
    // (it waits on delegated work, for example). That task must not hold the
    // agent's other queued work forever (#60): the next task starts.
    releaseRuns();
    await expect.poll(async () => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, running!.id), eq(heartbeatRuns.status, "succeeded")))).length, { timeout: 30_000, interval: 100 }).toBe(1);
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    await heartbeat.resumeQueuedRuns();
    await expect.poll(async () => (await started()).map((row) => String((row.issueId as Record<string, unknown>).issueId))
      .filter((id) => id !== activeIssueId).length, { timeout: 30_000, interval: 200 }).toBe(1);
  }, 120_000);
  // #163: an agent never holds two in_progress tasks, counting orphans, and
  // plugin/system transitions respect the cap without pausing the agent.
  async function seedLimitedCompany(agentNames: string[]) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Limit", issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "limit-owner",
    });
    await db.insert(authUsers).values({ id: "limit-owner", name: "Owner", email: "limit-owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "limit-owner", status: "active", membershipRole: "owner" });
    const agentIds = agentNames.map(() => randomUUID());
    for (const [index, name] of agentNames.entries()) {
      await db.insert(agents).values({
        id: agentIds[index]!, companyId, name, role: "engineer", status: "idle", adapterType: BLOCKING_ADAPTER, adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1, maxActiveIssues: 1 } }, permissions: {},
      });
    }
    return { companyId, agentIds };
  }

  const statusOf = async (issueId: string) => (await db.select({ status: issues.status }).from(issues)
    .where(eq(issues.id, issueId)))[0]?.status;

  it("an in_progress task whose run ended without a live run does not block the next one", async () => {
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    const { companyId, agentIds: [agentId] } = await seedLimitedCompany(["Developer"]);
    const orphanId = randomUUID();
    const nextId = randomUUID();
    await db.insert(issues).values([
      { id: orphanId, companyId, title: "Orphan", status: "in_progress", assigneeAgentId: agentId, startedAt: new Date() },
      { id: nextId, companyId, title: "Next", status: "todo", assigneeAgentId: agentId },
    ]);

    await issueService(db).update(nextId, { status: "in_progress", actorAgentId: agentId });

    expect(await statusOf(nextId)).toBe("in_progress");
    expect(await statusOf(orphanId)).toBe("todo");
    const logged = await db.select({ details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.entityId, orphanId), eq(activityLog.action, "issue.updated")));
    expect(logged.some((row) => (row.details as Record<string, unknown>)?.reason === "no_live_run_for_active_slot")).toBe(true);
  }, 60_000);

  it("an in_progress task waiting on a scheduled monitor keeps in_progress and does not block the next one (#348)", async () => {
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    const { companyId, agentIds: [agentId] } = await seedLimitedCompany(["CTO"]);
    const parkedId = randomUUID();
    const nextId = randomUUID();
    await db.insert(issues).values([
      { id: parkedId, companyId, title: "Parked on monitor", status: "in_progress", assigneeAgentId: agentId, startedAt: new Date(),
        monitorNextCheckAt: new Date(Date.now() + 10 * 60 * 1000), monitorScheduledBy: "assignee" },
      { id: nextId, companyId, title: "Next", status: "todo", assigneeAgentId: agentId },
    ]);

    await issueService(db).update(nextId, { status: "in_progress", actorAgentId: agentId });

    expect(await statusOf(nextId)).toBe("in_progress");
    // Still in_progress, so the monitor tick (in_progress/in_review only) can wake it.
    expect(await statusOf(parkedId)).toBe("in_progress");
  }, 60_000);

  it("a plugin transition into in_progress waits in todo while the agent is at its limit", async () => {
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    const { companyId, agentIds: [agentId] } = await seedLimitedCompany(["Developer"]);
    const activeId = randomUUID();
    const pluginId = randomUUID();
    await db.insert(issues).values([
      { id: activeId, companyId, title: "Active", status: "todo", assigneeAgentId: agentId },
      { id: pluginId, companyId, title: "From plugin", status: "todo", assigneeAgentId: agentId },
    ]);
    await heartbeat.wakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: activeId }, requestedByActorType: "system",
      contextSnapshot: { issueId: activeId, taskKey: activeId, wakeReason: "issue_assigned" },
    });
    await expect.poll(async () => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running")))).length, { timeout: 30_000, interval: 100 }).toBe(1);
    await db.update(issues).set({ status: "in_progress", startedAt: new Date() }).where(eq(issues.id, activeId));

    // No actor: this is how a plugin or the system moves the task.
    await issueService(db).update(pluginId, { status: "in_progress" });

    expect(await statusOf(pluginId)).toBe("todo");
    expect(await statusOf(activeId)).toBe("in_progress");
    const [agent] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
    expect(agent?.status).not.toBe("paused");
  }, 60_000);

  it("another agent keeps its own slot in parallel", async () => {
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    const { companyId, agentIds: [busyId, freeId] } = await seedLimitedCompany(["Busy", "Free"]);
    const busyIssueId = randomUUID();
    const freeIssueId = randomUUID();
    await db.insert(issues).values([
      { id: busyIssueId, companyId, title: "Busy task", status: "todo", assigneeAgentId: busyId! },
      { id: freeIssueId, companyId, title: "Free task", status: "todo", assigneeAgentId: freeId! },
    ]);
    await heartbeat.wakeup(busyId!, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: busyIssueId }, requestedByActorType: "system",
      contextSnapshot: { issueId: busyIssueId, taskKey: busyIssueId, wakeReason: "issue_assigned" },
    });
    await expect.poll(async () => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, busyId!), eq(heartbeatRuns.status, "running")))).length, { timeout: 30_000, interval: 100 }).toBe(1);
    await db.update(issues).set({ status: "in_progress", startedAt: new Date() }).where(eq(issues.id, busyIssueId));

    await issueService(db).update(freeIssueId, { status: "in_progress", actorAgentId: freeId! });

    expect(await statusOf(freeIssueId)).toBe("in_progress");
    expect(await statusOf(busyIssueId)).toBe("in_progress");
  }, 60_000);
});
