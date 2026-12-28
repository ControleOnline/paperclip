import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRuns, issueComments, issues, routines } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { cancelStaleRoutineExecutions } from "./stale-routine-executions.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("cancelStaleRoutineExecutions (paperclip#374)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("stale-routine-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function setup(routineStatus = "active") {
    const [company] = await db.insert(companies).values({ name: "Routines", issuePrefix: `S${randomUUID().slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Manager", status: "idle", lifecycleState: "ready" }).returning();
    const [routine] = await db.insert(routines).values({ companyId: company.id, title: "Board", assigneeAgentId: agent.id,
      status: routineStatus }).returning();
    return { company, agent, routine };
  }

  const execution = async (companyId: string, agentId: string, routineId: string, status: string, ageMinutes: number) => {
    const [row] = await db.insert(issues).values({ companyId, title: "Execution", status, assigneeAgentId: agentId,
      originKind: "routine_execution", originId: routineId, createdAt: new Date(Date.now() - ageMinutes * 60_000) }).returning();
    return row;
  };
  const statusOf = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!.status;

  it("cancels a blocked execution once a later execution of the routine is done", async () => {
    const { company, agent, routine } = await setup();
    const old = await execution(company.id, agent.id, routine.id, "blocked", 600);
    await execution(company.id, agent.id, routine.id, "done", 60);
    const result = await cancelStaleRoutineExecutions(db, { companyId: company.id });
    expect(result.cancelled).toEqual([old.id]);
    expect(await statusOf(old.id)).toBe("cancelled");
    const notes = await db.select().from(issueComments).where(eq(issueComments.issueId, old.id));
    expect(notes.some(note => note.body.includes("later execution"))).toBe(true);
  });

  it("cancels blocked and todo executions of an archived routine", async () => {
    const { company, agent, routine } = await setup("archived");
    const blocked = await execution(company.id, agent.id, routine.id, "blocked", 600);
    expect((await cancelStaleRoutineExecutions(db, { companyId: company.id })).cancelled).toEqual([blocked.id]);
    expect(await statusOf(blocked.id)).toBe("cancelled");
  });

  it("leaves a blocked execution with no later done one, and one with a live run", async () => {
    const { company, agent, routine } = await setup();
    const waiting = await execution(company.id, agent.id, routine.id, "blocked", 600);
    expect((await cancelStaleRoutineExecutions(db, { companyId: company.id })).cancelled).toEqual([]);
    await execution(company.id, agent.id, routine.id, "done", 60);
    await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running",
      startedAt: new Date(), contextSnapshot: { issueId: waiting.id } });
    expect((await cancelStaleRoutineExecutions(db, { companyId: company.id })).cancelled).toEqual([]);
    expect(await statusOf(waiting.id)).toBe("blocked");
  });

  it("never touches issues that are not routine executions", async () => {
    const { company, agent } = await setup("archived");
    const [manual] = await db.insert(issues).values({ companyId: company.id, title: "Manual", status: "blocked",
      assigneeAgentId: agent.id, originKind: "manual" }).returning();
    await cancelStaleRoutineExecutions(db, { companyId: company.id });
    expect(await statusOf(manual.id)).toBe("blocked");
  });
});
