import { randomUUID } from "node:crypto";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import {
  compareReleasedSlotOrder,
  MAX_READMISSIONS_PER_DAY,
  RELEASED_SLOT_READMITTED_ACTION,
  RELEASED_SLOT_REASON,
  releasedSlotReadmissionAllowed,
  wakeIdleAgentsForReleasedSlots,
} from "./released-slot-readmission.js";

describe("released-slot readmission rules (paperclip#360)", () => {
  it("wakes once per release and at most the daily cap", () => {
    expect(releasedSlotReadmissionAllowed({ readmissionsSinceRelease: 0, readmissionsLastDay: 0 })).toBe(true);
    expect(releasedSlotReadmissionAllowed({ readmissionsSinceRelease: 1, readmissionsLastDay: 1 })).toBe(false);
    expect(releasedSlotReadmissionAllowed({ readmissionsSinceRelease: 0, readmissionsLastDay: MAX_READMISSIONS_PER_DAY })).toBe(false);
  });

  it("orders by priority, then the oldest release", () => {
    const at = (iso: string) => new Date(iso);
    const rows = [
      { id: "low", priority: "low", releasedAt: at("2026-01-01") },
      { id: "high-new", priority: "high", releasedAt: at("2026-02-01") },
      { id: "high-old", priority: "high", releasedAt: at("2026-01-15") },
      { id: "critical", priority: "critical", releasedAt: at("2026-03-01") },
    ].sort(compareReleasedSlotOrder);
    expect(rows.map(row => row.id)).toEqual(["critical", "high-old", "high-new", "low"]);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("wakeIdleAgentsForReleasedSlots (paperclip#360)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("released-slot-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function setup(agentStatus: "idle" | "running" = "idle") {
    const [company] = await db.insert(companies).values({ name: "Released slot",
      issuePrefix: `R${randomUUID().slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: `Dev ${randomUUID().slice(0, 4)}`,
      status: agentStatus, lifecycleState: "ready", runtimeConfig: { heartbeat: { maxActiveIssues: 1 } } }).returning();
    return { company, agent };
  }

  async function releasedTask(companyId: string, agentId: string, priority = "medium") {
    const [task] = await db.insert(issues).values({ companyId, title: "Released slot", status: "todo",
      assigneeAgentId: agentId, priority }).returning();
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "system", action: "issue.updated",
      entityType: "issue", entityId: task.id, agentId, createdAt: new Date(Date.now() - 60 * 60_000),
      details: { status: "todo", previousStatus: "in_progress", reason: RELEASED_SLOT_REASON } });
    return task;
  }

  const ledger = (companyId: string) => db.select().from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.action, RELEASED_SLOT_READMITTED_ACTION)));

  it("wakes the idle agent for its most urgent released task, once per release", async () => {
    const { company, agent } = await setup();
    await releasedTask(company.id, agent.id, "low");
    const urgent = await releasedTask(company.id, agent.id, "critical");
    const wake = vi.fn(async () => ({ id: randomUUID() }));
    const first = await wakeIdleAgentsForReleasedSlots(db, wake, { companyId: company.id });
    expect(first.woken).toEqual([urgent.id]);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]).toEqual([agent.id, expect.objectContaining({
      issueStateGuard: { statuses: ["todo"], assigneeAgentId: agent.id },
      payload: expect.objectContaining({ issueId: urgent.id }) })]);
    // Next pass: the urgent one already had its wake for this release; the low one goes.
    const second = await wakeIdleAgentsForReleasedSlots(db, wake, { companyId: company.id });
    expect(second.woken).not.toContain(urgent.id);
    expect((await ledger(company.id)).length).toBe(2);
  });

  it("leaves the task while the agent still has a live run", async () => {
    const { company, agent } = await setup();
    await releasedTask(company.id, agent.id);
    const [other] = await db.insert(issues).values({ companyId: company.id, title: "Other", status: "in_progress",
      assigneeAgentId: agent.id }).returning();
    await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running",
      startedAt: new Date(), contextSnapshot: { issueId: other.id } });
    const wake = vi.fn(async () => ({ id: randomUUID() }));
    expect((await wakeIdleAgentsForReleasedSlots(db, wake, { companyId: company.id })).woken).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });

  it("does not touch a todo whose latest status change was not the slot release", async () => {
    const { company, agent } = await setup();
    const task = await releasedTask(company.id, agent.id);
    await db.insert(activityLog).values({ companyId: company.id, actorType: "user", actorId: "u1", action: "issue.updated",
      entityType: "issue", entityId: task.id, details: { status: "todo", previousStatus: "blocked" } });
    const wake = vi.fn(async () => ({ id: randomUUID() }));
    expect((await wakeIdleAgentsForReleasedSlots(db, wake, { companyId: company.id })).woken).toEqual([]);
  });
});
