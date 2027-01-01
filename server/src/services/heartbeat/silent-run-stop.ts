import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { logger } from "../../middleware/logger.js";
import { runPredatesAdapterChange } from "../model-fallback.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type SilenceInput = Pick<HeartbeatRun,
  "id" | "companyId" | "status" | "lastOutputAt" | "lastOutputSeq" | "lastOutputStream" | "processStartedAt" | "startedAt" | "createdAt">;

/**
 * ControleOnline fork (#305): a running execution with no new output for this
 * long is stopped so it frees its execution slot. On 21/12 an agent whose
 * provider stopped answering held the only slot for 47 minutes until an
 * operator cancelled it. The watchdog flags silence at 15 minutes; a run
 * still silent at twice that is treated as stuck.
 */
export const RUN_SILENCE_STOP_AFTER_MS = 30 * 60_000;
export const RUN_SILENCE_STOP_ERROR_CODE = "run_output_silence_timeout";
/**
 * agents-brain-community#722: a run on a fallback (reserve) option, or one
 * that started before the agent went back to its primary, is stopped as soon
 * as the watchdog calls its silence critical (15 min). The free reserve model
 * hangs without answering; waiting 30-60 min per run froze the SysAdmin's
 * exclusive admission for hours on 01/01.
 */
export const RUN_SILENCE_STOP_FALLBACK_AFTER_MS = 15 * 60_000;

export function createSilentRunStop(db: Db, deps: {
  /** The watchdog's view of the run: a snoozed or dismissed silence is not "critical". */
  buildRunOutputSilence: (run: SilenceInput, now: Date) => Promise<{ level: string; silenceAgeMs: number | null }>;
  cancelRun: (runId: string, reason: string, options: {
    errorCode: string; resultJson: Record<string, unknown>; eventMessage: string; eventPayload: Record<string, unknown>;
  }) => Promise<unknown>;
  stopAfterMs?: number;
  fallbackStopAfterMs?: number;
}) {
  const stopAfterMs = deps.stopAfterMs ?? RUN_SILENCE_STOP_AFTER_MS;
  const fallbackStopAfterMs = Math.min(deps.fallbackStopAfterMs ?? RUN_SILENCE_STOP_FALLBACK_AFTER_MS, stopAfterMs);

  /** A run on a fallback option, or on an option the agent already left. */
  async function runsOnFallback(agentId: string, onFallback: boolean, startedAt: Date | null): Promise<boolean> {
    if (onFallback) return true;
    return runPredatesAdapterChange(db, agentId, startedAt);
  }

  /** Stops running executions silent past the limit. Returns the ids it stopped. */
  return async function stopSilentRuns(scope: { companyId?: string; runId?: string } = {}, now = new Date()): Promise<string[]> {
    const cutoff = new Date(now.getTime() - fallbackStopAfterMs);
    const lastActivity = sql`coalesce(${heartbeatRuns.lastOutputAt}, ${heartbeatRuns.processStartedAt}, ${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt})`;
    const candidates = await db.select({
      id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, status: heartbeatRuns.status,
      lastOutputAt: heartbeatRuns.lastOutputAt, lastOutputSeq: heartbeatRuns.lastOutputSeq,
      lastOutputStream: heartbeatRuns.lastOutputStream, processStartedAt: heartbeatRuns.processStartedAt,
      startedAt: heartbeatRuns.startedAt, createdAt: heartbeatRuns.createdAt,
      agentId: heartbeatRuns.agentId,
      onFallback: sql<boolean>`(${agents.runtimeConfig} -> 'modelFallbackState') is not null`,
    }).from(heartbeatRuns).leftJoin(agents, eq(agents.id, heartbeatRuns.agentId)).where(and(
      eq(heartbeatRuns.status, "running"),
      // Native sessions report progress through their own event stream.
      eq(heartbeatRuns.runtimeMode, "legacy"),
      scope.companyId ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
      scope.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
      sql`${lastActivity} < ${cutoff.toISOString()}::timestamptz`,
    )).limit(20);
    const stopped: string[] = [];
    for (const { agentId, onFallback, ...run } of candidates) {
      try {
        const silence = await deps.buildRunOutputSilence(run, now);
        if (silence.level !== "critical") continue;
        const silenceAgeMs = silence.silenceAgeMs ?? 0;
        if (silenceAgeMs < fallbackStopAfterMs) continue;
        const limitMs = silenceAgeMs >= stopAfterMs || !(await runsOnFallback(agentId, Boolean(onFallback), run.startedAt ?? run.createdAt))
          ? stopAfterMs : fallbackStopAfterMs;
        if (silenceAgeMs < limitMs) continue;
        const minutes = Math.round((silence.silenceAgeMs ?? limitMs) / 60_000);
        const reason = `Stopped after ${minutes} minutes without output, so the execution slot is free for other work`;
        await deps.cancelRun(run.id, reason, {
          errorCode: RUN_SILENCE_STOP_ERROR_CODE,
          resultJson: {
            cancelledByActorType: "system",
            outputSilenceTimeout: { silenceAgeMs: silence.silenceAgeMs, stopAfterMs: limitMs, lastOutputAt: run.lastOutputAt?.toISOString() ?? null },
          },
          eventMessage: reason,
          eventPayload: { silenceAgeMs: silence.silenceAgeMs, stopAfterMs: limitMs },
        });
        stopped.push(run.id);
        logger.warn({ runId: run.id, silenceAgeMs: silence.silenceAgeMs }, "stopped a run with no output past the silence limit");
      } catch (err) {
        logger.warn({ err, runId: run.id }, "failed to stop a silent run");
      }
    }
    return stopped;
  };
}
