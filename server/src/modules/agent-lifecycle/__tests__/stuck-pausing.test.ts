import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { legacyControllerBootId } from "../../../services/legacy-controller-lease.js";
import { currentControllerProcessStamp } from "../../../services/controller-process-identity.js";
import type { LifecycleDriver } from "../application/ports.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("an agent stuck in pausing", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-stuck-pausing-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  const past = new Date("2000-01-01T00:00:00Z");
  async function fixture() {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Stuck pause", issuePrefix: `S${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Manager",
      adapterType: "process", status: "idle", lifecycleState: "ready" }).returning();
    return { company, agent };
  }
  function worker(runHost: LifecycleDriver["runHost"] = createLifecycleDriver(db, {} as never).runHost) {
    return configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete", runHost });
  }
  const current = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  const runRow = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;

  it("cancels a pending pause when a resume clears every hold, without waiting for its Stop", async () => {
    const { agent } = await fixture();
    // A Stop that never finishes.
    const work = worker(async current => current.lifecycleState === "pausing" ? { pending: "run_not_terminal" } : "complete");
    try {
      await createAgentLifecycle(db).pauseAgent(agent.id);
      await work.process(agent.id);
      expect(await current(agent.id)).toMatchObject({ lifecycleState: "pausing", lifecycleHolds: ["manual"] });
      await createAgentLifecycle(db).resumeAgent(agent.id);
      expect(await current(agent.id)).toMatchObject({ lifecycleState: "resuming", lifecycleHolds: [] });
      await work.process(agent.id);
      expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleHolds: [] });
    } finally { await work.stop(); }
  });

  it("keeps pausing when a resume leaves a hold", async () => {
    const { agent } = await fixture();
    await db.update(agents).set({ lifecycleState: "pausing", status: "paused", lifecycleHolds: ["budget"] }).where(eq(agents.id, agent.id));
    await createAgentLifecycle(db).resumeAgent(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "pausing", lifecycleHolds: ["budget"] });
  });

  it.each([
    ["running, never recorded a process", { status: "running", executionStage: "running" }],
    ["cancelled without stop proof", { status: "cancelled", executionStage: "running", finishedAt: past }],
    ["cancelled, owned by this idle server", { status: "cancelled", executionStage: "running", finishedAt: past,
      controllerBootId: legacyControllerBootId, controllerProcess: currentControllerProcessStamp() }],
  ])("finishes a pause whose orphaned legacy run is %s", async (_name, patch) => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, invocationSource: "on_demand",
      runtimeMode: "legacy", startedAt: past, controllerLeaseExpiresAt: past, ...patch } as never).returning();
    const work = worker();
    try {
      await createAgentLifecycle(db).pauseAgent(agent.id);
      await work.process(agent.id);
      expect(await current(agent.id)).toMatchObject({ lifecycleState: "paused", status: "paused", lifecycleHolds: ["manual"] });
      expect(await runRow(run.id)).toMatchObject({ status: "cancelled", executionStage: "settled",
        resultJson: expect.objectContaining({ executionCancellation: expect.objectContaining({ state: "acknowledged", orphaned: true }) }) });
      await createAgentLifecycle(db).resumeAgent(agent.id);
      await work.process(agent.id);
      expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", lifecycleHolds: [] });
    } finally { await work.stop(); }
  });

  it("keeps waiting while a cancelled legacy run's controller lease is still held", async () => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, invocationSource: "on_demand",
      runtimeMode: "legacy", status: "cancelled", startedAt: past, finishedAt: past, executionStage: "running",
      controllerLeaseExpiresAt: new Date(Date.now() + 60_000) } as never).returning();
    await db.update(agents).set({ lifecycleState: "pausing", status: "paused", lifecycleHolds: ["manual"],
      lifecycleOperation: { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0 } as never }).where(eq(agents.id, agent.id));
    expect(await createLifecycleDriver(db, {} as never).runHost(await current(agent.id) as never)).toEqual({ pending: "run_controller_lease_held" });
    expect((await runRow(run.id)).resultJson?.executionCancellation).toBeUndefined();
  });
});
