import { and, desc, eq, gt, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";

/**
 * ControleOnline fork (#110): default number of times recovery may reschedule
 * the "AI provider quota" monitor for one task before it stops and hands the
 * task to a person. Without a bound, a task whose account never recovers was
 * rescheduled dozens of times in silence.
 */
export const PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS = 24;

/**
 * Reschedules allowed per task, from `PAPERCLIP_PROVIDER_QUOTA_MONITOR_MAX_ATTEMPTS`.
 * Unset or invalid uses the default; `0` disables the bound.
 */
export function providerQuotaMonitorMaxAttempts(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.PAPERCLIP_PROVIDER_QUOTA_MONITOR_MAX_ATTEMPTS?.trim();
  if (!raw) return PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0 || String(value) !== raw) return PROVIDER_QUOTA_MONITOR_DEFAULT_MAX_ATTEMPTS;
  return value === 0 ? null : value;
}

/**
 * Quota monitor reschedules recorded for this task since its last run the
 * provider answered. A success (or provider output without a limit failure)
 * starts a new count, so an old quota episode never shortens a new one.
 */
export async function providerQuotaMonitorReschedules(
  db: Pick<Db, "select">,
  issue: { id: string; companyId: string },
): Promise<number> {
  const [answered] = await db
    .select({ finishedAt: heartbeatRuns.finishedAt })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, issue.companyId),
      eq(heartbeatRuns.issueId, issue.id),
      sql`${heartbeatRuns.finishedAt} is not null`,
      sql`(${heartbeatRuns.status} = 'succeeded' or (
        coalesce((${heartbeatRuns.resultJson} #>> '{usage,outputTokens}')::numeric, 0) > 0
        and ${heartbeatRuns.resultJson} -> 'providerFailure' is null
        and coalesce(${heartbeatRuns.errorCode}, '') not in ('provider_quota', 'provider_limit_wait')))`,
    ))
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(1);
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, issue.companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issue.id),
      eq(activityLog.action, "issue.monitor_scheduled"),
      sql`${activityLog.details} ->> 'source' = 'recovery.provider_quota'`,
      answered?.finishedAt ? gt(activityLog.createdAt, answered.finishedAt) : undefined,
    ));
  return Number(row?.count ?? 0);
}
