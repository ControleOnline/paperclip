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
  }, 30_000);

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

    // The current run ends with its task still active: no other task starts.
    releaseRuns();
    await expect.poll(async () => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, running!.id), eq(heartbeatRuns.status, "succeeded")))).length, { timeout: 30_000, interval: 100 }).toBe(1);
    runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // Only follow-up work on the active task may run (for example a disposition repair); other tasks stay queued.
    const startedIssues = (await started()).map((row) => String((row.issueId as Record<string, unknown>).issueId));
    expect(startedIssues.filter((id) => id !== activeIssueId)).toEqual([]);
    const inProgress = await db.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.assigneeAgentId, agentId), eq(issues.status, "in_progress")));
    expect(inProgress.map((row) => row.id)).toEqual([activeIssueId]);
  }, 120_000);
});
