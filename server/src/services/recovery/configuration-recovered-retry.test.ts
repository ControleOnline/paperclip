import { randomUUID } from "node:crypto";
import { activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { CONFIGURATION_RECOVERED_KEY_PREFIX, retryTasksAfterConfigurationRecovered } from "./configuration-recovered-retry.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("configuration escalation after the configuration is repaired", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("configuration-recovered-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function escalated(input: { agentStatus?: "idle" | "paused"; reason?: string } = {}) {
    const [company] = await db.insert(companies).values({ name: "Configuration recovered", issuePrefix: `C${randomUUID().slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Worker", status: input.agentStatus ?? "idle", lifecycleState: "ready" }).returning();
    const [task] = await db.insert(issues).values({ companyId: company.id, title: "Ship the change", status: "blocked", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "failed",
      errorCode: "configuration_incomplete", error: "No Codex credentials", responsibleUserId: "local-board",
      resultJson: { configurationIncomplete: { reason: input.reason ?? "codex_credentials_missing" } },
      startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 110_000),
      contextSnapshot: { issueId: task.id } }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId: company.id, sourceIssueId: task.id,
      kind: "configuration_validation", cause: "configuration_incomplete", fingerprint: randomUUID(),
      status: "active", ownerType: "board", returnOwnerAgentId: agent.id, createdAt: new Date(Date.now() - 100_000),
      evidence: { latestRunId: run.id, routingPolicy: "board_escalation_no_takeover_v1" },
      nextAction: "Set the secret this agent needs, then press Retry" }).returning();
    return { company, agent, task, action };
  }

  const retries = (companyId: string) => db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "task_retry")));
  const agentUpdated = (companyId: string, agentId: string) => db.insert(activityLog).values({ companyId,
    actorType: "user", actorId: "local-board", action: "agent.updated", entityType: "agent", entityId: agentId });

  it("keeps the escalation while nothing was repaired", async () => {
    const f = await escalated();
    expect(await retryTasksAfterConfigurationRecovered(db, null, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(0);
  });

  it("keeps the escalation while the agent cannot run", async () => {
    const f = await escalated({ agentStatus: "paused" });
    await agentUpdated(f.company.id, f.agent.id);
    expect(await retryTasksAfterConfigurationRecovered(db, null, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(0);
  });

  it("leaves workspace-owned gaps to the board", async () => {
    const f = await escalated({ reason: "workspace_base_ref_unresolved" });
    await agentUpdated(f.company.id, f.agent.id);
    expect(await retryTasksAfterConfigurationRecovered(db, null, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(0);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    expect(action.evidence.configurationRecoveredRetry).toMatchObject({ state: "not_requested", reason: "workspace_configuration" });
  });

  it("presses Retry once after the agent's configuration changed", async () => {
    const f = await escalated();
    await agentUpdated(f.company.id, f.agent.id);
    const resume = vi.fn(async () => null);
    expect(await retryTasksAfterConfigurationRecovered(db, resume, { companyId: f.company.id })).toEqual({ requested: [f.action.id] });
    const [retry] = await retries(f.company.id);
    expect(retry).toMatchObject({ idempotencyKey: `task-retry:${CONFIGURATION_RECOVERED_KEY_PREFIX}${f.action.id}`,
      requestedByActorId: "local-board" });
    expect(resume).toHaveBeenCalledWith(f.company.id, retry.id);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    expect(action.evidence.configurationRecoveredRetry).toMatchObject({ state: "requested", requestId: retry.id });
    // A later sweep never presses it again, even if the retried run fails the same gate.
    await agentUpdated(f.company.id, f.agent.id);
    expect(await retryTasksAfterConfigurationRecovered(db, resume, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(1);
  });

  it("presses Retry after a company secret is set", async () => {
    const f = await escalated();
    await db.insert(activityLog).values({ companyId: f.company.id, actorType: "user", actorId: "local-board",
      action: "secret.created", entityType: "secret", entityId: randomUUID() });
    expect(await retryTasksAfterConfigurationRecovered(db, null, { companyId: f.company.id })).toEqual({ requested: [f.action.id] });
  });

  it("presses Retry after the agent succeeded a run since the escalation", async () => {
    const f = await escalated();
    await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "succeeded",
      startedAt: new Date(Date.now() - 20_000), finishedAt: new Date(Date.now() - 10_000), contextSnapshot: {} });
    expect(await retryTasksAfterConfigurationRecovered(db, null, { companyId: f.company.id })).toEqual({ requested: [f.action.id] });
  });
});
