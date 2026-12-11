import { randomUUID } from "node:crypto";
import { activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { REVIEWER_RECOVERED_KEY_PREFIX, retryReviewsAfterReviewerRecovered } from "./reviewer-recovered-retry.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("review escalation after its reviewer recovers", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("reviewer-recovered-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function escalatedReview(agentStatus: "idle" | "error") {
    const [company] = await db.insert(companies).values({ name: "Reviewer recovered", issuePrefix: `V${randomUUID().slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Reviewer", status: agentStatus, lifecycleState: "ready" }).returning();
    const [task] = await db.insert(issues).values({ companyId: company.id, title: "Review the change", status: "blocked", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "failed",
      errorCode: "configuration_incomplete", error: "Reviewer could not start", responsibleUserId: "local-board",
      startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 110_000),
      contextSnapshot: { issueId: task.id } }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId: company.id, sourceIssueId: task.id,
      kind: "stranded_assigned_issue", cause: "execution_review_participant_recovery", fingerprint: randomUUID(),
      status: "active", ownerType: "board", returnOwnerAgentId: agent.id, createdAt: new Date(Date.now() - 100_000),
      evidence: { latestRunId: run.id, routingPolicy: "board_escalation_no_takeover_v1" },
      nextAction: "Choose a reviewer, or press Retry" }).returning();
    return { company, agent, task, action };
  }

  const retries = (companyId: string) => db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "task_retry")));

  it("waits while the reviewer cannot run", async () => {
    const f = await escalatedReview("error");
    const resume = vi.fn(async () => null);
    expect(await retryReviewsAfterReviewerRecovered(db, resume, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it("waits for a repair after the escalation, not just an idle reviewer", async () => {
    const f = await escalatedReview("idle");
    expect(await retryReviewsAfterReviewerRecovered(db, null, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(0);
  });

  it("presses Retry once after the reviewer's error is cleared", async () => {
    const f = await escalatedReview("idle");
    await db.insert(activityLog).values({ companyId: f.company.id, actorType: "user", actorId: "local-board",
      action: "agent.error_cleared", entityType: "agent", entityId: f.agent.id });
    const resume = vi.fn(async () => null);
    expect(await retryReviewsAfterReviewerRecovered(db, resume, { companyId: f.company.id })).toEqual({ requested: [f.action.id] });
    const [retry] = await retries(f.company.id);
    expect(retry).toMatchObject({ idempotencyKey: `task-retry:${REVIEWER_RECOVERED_KEY_PREFIX}${f.action.id}`,
      requestedByActorId: "local-board" });
    expect(resume).toHaveBeenCalledWith(f.company.id, retry.id);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    expect(action.evidence.reviewerRecoveredRetry).toMatchObject({ state: "requested", requestId: retry.id });
    // A later sweep never presses it again.
    expect(await retryReviewsAfterReviewerRecovered(db, resume, { companyId: f.company.id })).toEqual({ requested: [] });
    expect(await retries(f.company.id)).toHaveLength(1);
  });
});
