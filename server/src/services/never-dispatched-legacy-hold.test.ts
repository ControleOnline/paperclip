import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { legacyExecutionNeedsReconciliation, legacyExecutionNeedsReconciliationWithEvidence } from "./legacy-execution-recovery.js";
import { isNeverDispatchedLegacyRunVerified } from "./pre-dispatch-execution-evidence.js";

type RunPatch = Partial<typeof heartbeatRuns.$inferInsert>;

describe("legacy reconciliation hold for a run that never left the queue (#249)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("never-dispatched-legacy-hold-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  /** A blocked task held by the resolved no-replay decision that terminalization records. */
  async function fixture(run: RunPatch) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Never dispatched", issuePrefix: `N${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer",
      adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Held task", status: "blocked", assigneeAgentId: agentId });
    const [source] = await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, runtimeMode: "legacy",
      status: "failed", contextSnapshot: { issueId }, ...run }).returning();
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${runId}`,
      status: "resolved", outcome: "blocked", ownerType: "board", nextAction: "Automatic recovery stopped.",
      evidence: { runId, automaticRecovery: { policy: "preserve_without_replay_v1", runId, replay: "blocked", actionOutcome: "unknown" } } });
    return { companyId, agentId, issueId, source: source! };
  }

  it.each<[string, RunPatch]>([
    ["failed without a finish or error", {}],
    ["cancelled by an agent lifecycle stop", { status: "cancelled", errorCode: "cancelled",
      error: "Agent lifecycle stop requested", finishedAt: new Date() }],
    ["cancelled by an agent pause", { status: "cancelled", errorCode: "agent_paused", finishedAt: new Date() }],
  ])("needs no reconciliation and readmits the task when the run was %s", async (_label, patch) => {
    const f = await fixture(patch);
    // The row alone is still not proof for callers without a database.
    expect(legacyExecutionNeedsReconciliation(f.source)).toBe(true);
    expect(await isNeverDispatchedLegacyRunVerified(db, f.source)).toBe(true);
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.source)).toBe(false);
    // Admission no longer refuses the assigned-work continuation behind this hold.
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it.each<[string, RunPatch]>([
    ["started", { startedAt: new Date() }],
    ["resolved its runtime", { runtimeModeResolvedAt: new Date() }],
    ["recorded a process", { processPid: 4242 }],
    ["recorded a provider session", { sessionIdAfter: "provider-session" }],
    ["claimed a controller", { controllerBootId: randomUUID() }],
    ["entered an execution stage", { executionStage: "preparing" }],
  ])("keeps the hold when the run %s", async (_label, patch) => {
    const f = await fixture({ ...patch, finishedAt: new Date() });
    expect(await isNeverDispatchedLegacyRunVerified(db, f.source)).toBe(false);
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.source)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("keeps the hold when an execution event shows the adapter was invoked", async () => {
    const f = await fixture({ finishedAt: new Date() });
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.source.id, agentId: f.agentId,
      seq: 1, eventType: "adapter.invoke" });
    expect(await isNeverDispatchedLegacyRunVerified(db, f.source)).toBe(false);
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.source)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("keeps the hold when unsafe saved files are owed", async () => {
    const f = await fixture({ resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } });
    await db.update(issueRecoveryActions).set({ evidence: { runId: f.source.id, workspaceRestoreFailure: "restore_unsafe_archive",
      automaticRecovery: { policy: "preserve_without_replay_v1", runId: f.source.id, replay: "blocked", actionOutcome: "unknown" } } })
      .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.source)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
});
