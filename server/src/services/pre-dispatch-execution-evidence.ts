import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { hasRequiredWorkspaceRecovery, LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

type Run = typeof heartbeatRuns.$inferSelect;

export function isPreDispatchResourceWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && evidence?.providerWorkStarted === false &&
    (run.errorCode === "workspace_busy" && evidence.kind === "workspace_wait" ||
      run.errorCode === "agent_directory_busy" && evidence.kind === "agent_directory_wait" ||
      ["ai_connection_busy", "ai_connection_pool_exhausted", "provider_limit_wait"].includes(run.errorCode ?? "") &&
      evidence.kind === "ai_connection_wait");
}

export function isAgentDirectoryPreparationWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  const cancellation = run.resultJson?.cancellation as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && run.errorCode === "agent_directory_busy"
    && evidence?.kind === "agent_directory_wait" && evidence.providerWorkStarted === false
    && cancellation?.source === "control_plane" && cancellation.expected === true;
}

export function agentDirectoryPreparationWaitPredicate() {
  return sql`(${heartbeatRuns.runtimeMode} = 'legacy' and ${heartbeatRuns.status} = 'cancelled'
    and ${heartbeatRuns.errorCode} = 'agent_directory_busy'
    and ${heartbeatRuns.resultJson}#>>'{executionRecovery,kind}' = 'agent_directory_wait'
    and ${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb
    and ${heartbeatRuns.resultJson}#>>'{cancellation,source}' = 'control_plane'
    and ${heartbeatRuns.resultJson}#>'{cancellation,expected}' = 'true'::jsonb)`;
}

export function executionStartedEventPredicate() {
  return or(isNotNull(heartbeatRunEvents.sourceEventId), inArray(heartbeatRunEvents.eventType,
    ["adapter.invoke", PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "harness.ready", "session.started",
      "session.resumed", "session.updated", "turn.started", "provider.event", "provider.rpc_result", "tool.execution.started"]));
}

/** Both dispatch cancellation policies require this same retained-evidence
 * proof. Each caller still owns its terminal status and admission receipt. */
export function noRetainedExecutionPredicate() {
  return and(
    isNull(heartbeatRuns.startedAt), isNull(heartbeatRuns.runtimeModeResolvedAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    isNull(heartbeatRuns.controllerBootId), isNull(heartbeatRuns.controllerLeaseExpiresAt), isNull(heartbeatRuns.executionStage),
    sql`coalesce(${heartbeatRuns.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'`,
    sql`coalesce(${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  );
}

/** Every column that dispatch writes once a run leaves the queue. */
const DISPATCH_FIELDS = ["startedAt", "runtimeModeResolvedAt", "processPid", "processGroupId", "processStartedAt",
  "nativeIssueId", "nativeSessionId", "sessionIdAfter", "controllerBootId", "controllerLeaseExpiresAt",
  "executionStage"] as const satisfies ReadonlyArray<keyof Run>;
/** Terminal statuses a legacy run can reach while it is still waiting for dispatch. */
const NEVER_DISPATCHED_STATUSES = ["failed", "cancelled"] as const;
/** A dispatch refused behind an existing hold proves itself only through its own
 * executionWait receipt (pre-dispatch-execution-wait.ts), never by empty fields. */
const RECEIPT_ONLY_DISPATCH_REFUSAL = "execution_reconciliation_required";

export type NeverDispatchedLegacyRunCandidate = Pick<Run, "runtimeMode" | "status" | "errorCode" | "resultJson">
  & Partial<Pick<Run, (typeof DISPATCH_FIELDS)[number]>>;

/**
 * Row-level candidate for a legacy run that ended (failed or cancelled) before
 * dispatch: every dispatch field is still empty and no saved-file recovery is
 * owed. A missing field counts as unknown, never as empty. This alone is not
 * proof; isNeverDispatchedLegacyRunVerified confirms it against retained state.
 */
export function isNeverDispatchedLegacyRunCandidate(run: NeverDispatchedLegacyRunCandidate): boolean {
  return run.runtimeMode === "legacy"
    && (NEVER_DISPATCHED_STATUSES as readonly string[]).includes(run.status)
    && run.errorCode !== RECEIPT_ONLY_DISPATCH_REFUSAL
    && DISPATCH_FIELDS.every(field => run[field] === null)
    && run.resultJson?.workspaceRestoreFailure !== "restore_unsafe_archive"
    && !hasRequiredWorkspaceRecovery(run.resultJson);
}

/** A legacy run that failed or was cancelled with no retained execution: no
 * dispatch field, runner state, lease, native finalization or execution event. */
export function neverDispatchedLegacyRunPredicate() {
  return and(
    eq(heartbeatRuns.runtimeMode, "legacy"),
    inArray(heartbeatRuns.status, [...NEVER_DISPATCHED_STATUSES]),
    sql`${heartbeatRuns.errorCode} is distinct from ${RECEIPT_ONLY_DISPATCH_REFUSAL}`,
    noRetainedExecutionPredicate(),
  );
}

/**
 * A legacy run that never left the queue never called its provider, so there
 * is no unknown action outcome to reconcile. Both the row and every retained
 * execution reference must agree; any dispatch evidence keeps the hold.
 */
export async function isNeverDispatchedLegacyRunVerified(db: Db, run: Run): Promise<boolean> {
  if (!isNeverDispatchedLegacyRunCandidate(run)) return false;
  const [unstarted] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), neverDispatchedLegacyRunPredicate(),
  )).limit(1);
  return Boolean(unstarted);
}
