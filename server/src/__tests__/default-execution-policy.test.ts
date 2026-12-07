import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn() }) }));

import { issueService } from "../services/issues.ts";
import {
  applyDefaultExecutionPolicyToNotStartedIssues,
  prepareDefaultExecutionPolicy,
} from "../services/default-execution-policy.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

const reviewBy = (agentId: string) => ({ stages: [{ type: "review", participants: [{ type: "agent", agentId }] }] });
const reviewerOf = (policy: unknown) =>
  ((policy as { stages?: { type: string; participants: { agentId: string | null }[] }[] } | null)?.stages ?? [])
    .filter((stage) => stage.type === "review").flatMap((stage) => stage.participants.map((p) => p.agentId));

describeEmbeddedPostgres("default execution policy (ControleOnline #37)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let projectId = "";
  let ctoId = "";
  let devId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-default-policy-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed() {
    companyId = randomUUID(); projectId = randomUUID(); ctoId = randomUUID(); devId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Policy", issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "policy-owner",
    });
    await db.insert(authUsers).values({ id: "policy-owner", name: "Owner", email: "policy-owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "policy-owner", status: "active", membershipRole: "owner" });
    for (const [id, name] of [[ctoId, "CTO"], [devId, "Developer"]] as const) {
      await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "idle", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    }
    await db.insert(projects).values({ id: projectId, companyId, name: "Governance" });
  }

  it("gives a new task the company default, and the project default wins", async () => {
    await seed();
    await db.update(companies).set({ defaultExecutionPolicy: await prepareDefaultExecutionPolicy(db, companyId, reviewBy(ctoId)) as never }).where(eq(companies.id, companyId));
    const service = issueService(db);

    const plain = await service.create(companyId, { title: "No project", assigneeAgentId: devId, createdByUserId: "policy-owner" } as never);
    expect(reviewerOf(plain.executionPolicy)).toEqual([ctoId]);

    await db.update(projects).set({ defaultExecutionPolicy: await prepareDefaultExecutionPolicy(db, companyId, reviewBy(devId)) as never }).where(eq(projects.id, projectId));
    const inProject = await service.create(companyId, { title: "In project", projectId, assigneeAgentId: ctoId, createdByUserId: "policy-owner" } as never);
    expect(reviewerOf(inProject.executionPolicy)).toEqual([devId]);

    const own = await service.create(companyId, { title: "Own policy", executionPolicy: reviewBy(devId), createdByUserId: "policy-owner" } as never);
    expect(reviewerOf(own.executionPolicy)).toEqual([devId]);
  }, 60_000);

  it("applies a saved default to open tasks that have not started, and only to them", async () => {
    await seed();
    const ids = { todo: randomUUID(), backlog: randomUUID(), started: randomUUID(), done: randomUUID(), own: randomUUID() };
    await db.insert(issues).values([
      { id: ids.todo, companyId, projectId, title: "todo", status: "todo" },
      { id: ids.backlog, companyId, title: "backlog", status: "backlog" },
      { id: ids.started, companyId, title: "started", status: "in_progress", startedAt: new Date() },
      { id: ids.done, companyId, title: "done", status: "done" },
      { id: ids.own, companyId, title: "own", status: "todo", executionPolicy: { mode: "normal", commentRequired: true, stages: [] } },
    ]);
    await db.update(companies).set({ defaultExecutionPolicy: await prepareDefaultExecutionPolicy(db, companyId, reviewBy(ctoId)) as never }).where(eq(companies.id, companyId));

    expect(await applyDefaultExecutionPolicyToNotStartedIssues(db, { companyId })).toBe(2);
    const rows = new Map((await db.select().from(issues)).map((row) => [row.id, row.executionPolicy]));
    expect(reviewerOf(rows.get(ids.todo))).toEqual([ctoId]);
    expect(reviewerOf(rows.get(ids.backlog))).toEqual([ctoId]);
    expect(rows.get(ids.started)).toBeNull();
    expect(rows.get(ids.done)).toBeNull();
    expect(reviewerOf(rows.get(ids.own))).toEqual([]);
    expect(await applyDefaultExecutionPolicyToNotStartedIssues(db, { companyId })).toBe(0);
  }, 60_000);

  it("refuses a default that names an agent of another company", async () => {
    await seed();
    await expect(prepareDefaultExecutionPolicy(db, companyId, reviewBy(randomUUID()))).rejects.toMatchObject({ status: 422 });
    await expect(prepareDefaultExecutionPolicy(db, companyId, null)).resolves.toBeNull();
  });
});
