import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { eq } from "drizzle-orm";
import { AgentRunSlotsFull, HeldByPausingAgentRun, assertAgentRunSlotFree } from "../services/heartbeat/run-slot-admission.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres instance run limit tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("instance run limit with agents outside it", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previous = process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("run-slot-instance-limit-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    if (previous === undefined) delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    else process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = previous;
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const agent = async (name: string, heartbeat: Record<string, unknown>) => {
      const id = randomUUID();
      await db.insert(agents).values({
        id, companyId, name, role: "general", status: "idle", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1, ...heartbeat } }, permissions: {},
      });
      return id;
    };
    const run = async (agentId: string, status: "running" | "queued") => {
      const [row] = await db.insert(heartbeatRuns).values({
        id: randomUUID(), companyId, agentId, invocationSource: "assignment", status, contextSnapshot: {},
      }).returning();
      return row!;
    };
    return {
      developer: await agent("Developer", {}),
      reviewer: await agent("QA", {}),
      responder: await agent("SysAdmin", { outsideInstanceRunLimit: true }),
      incident: await agent("Incident", { outsideInstanceRunLimit: true, pausesOtherAgents: true }),
      pauseOnly: await agent("Pause only", { pausesOtherAgents: true }),
      run,
    };
  }

  it("starts the agent outside the limit while another agent fills the instance", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { developer, responder, run } = await seed();
    await run(developer, "running");
    await expect(assertAgentRunSlotFree(db, await run(responder, "queued"))).resolves.toBeUndefined();
  });

  it("does not count the agent outside the limit against the others", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { developer, reviewer, responder, run } = await seed();
    await run(responder, "running");
    await expect(assertAgentRunSlotFree(db, await run(developer, "queued"))).resolves.toBeUndefined();
    await run(developer, "running");
    await expect(assertAgentRunSlotFree(db, await run(reviewer, "queued"))).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("keeps the per-agent limit for the agent outside the instance limit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { responder, run } = await seed();
    await run(responder, "running");
    await expect(assertAgentRunSlotFree(db, await run(responder, "queued"))).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("holds every other agent of the company while an agent that pauses the others runs", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { developer, responder, incident, run } = await seed();
    const pausing = await run(incident, "running");
    await expect(assertAgentRunSlotFree(db, await run(developer, "queued")))
      .rejects.toMatchObject({ name: "HeldByPausingAgentRun", pausingRunId: pausing.id, pausingAgentId: incident });
    // Agents outside the instance limit wait as well.
    await expect(assertAgentRunSlotFree(db, await run(responder, "queued"))).rejects.toBeInstanceOf(HeldByPausingAgentRun);
  });

  it("lets the others start again once the pausing run ends", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { developer, incident, run } = await seed();
    const pausing = await run(incident, "running");
    const queued = await run(developer, "queued");
    await expect(assertAgentRunSlotFree(db, queued)).rejects.toBeInstanceOf(HeldByPausingAgentRun);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, pausing.id));
    await expect(assertAgentRunSlotFree(db, queued)).resolves.toBeUndefined();
  });

  it("starts the pausing agent at once while a common run fills the instance", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { developer, incident, run } = await seed();
    await run(developer, "running");
    await expect(assertAgentRunSlotFree(db, await run(incident, "queued"))).resolves.toBeUndefined();
  });

  it("starts an agent that pauses the others at once even without outsideInstanceRunLimit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    const { developer, pauseOnly, run } = await seed();
    await run(developer, "running");
    await expect(assertAgentRunSlotFree(db, await run(pauseOnly, "queued"))).resolves.toBeUndefined();
  });

  it("does not hold agents of another company", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "2";
    const first = await seed();
    const second = await seed();
    await first.run(first.incident, "running");
    await expect(assertAgentRunSlotFree(db, await second.run(second.developer, "queued"))).resolves.toBeUndefined();
  });
});
