import { useEffect, useState } from "react";
import type { Agent, AgentProviderLimit } from "@paperclipai/shared";

/**
 * Remaining time as a compact countdown: "2d 4h", "3h12m", "12m", "45s".
 * Returns null when the time already passed.
 */
export function formatLimitCountdown(resetAt: string | Date, now: number): string | null {
  const target = typeof resetAt === "string" ? Date.parse(resetAt) : resetAt.getTime();
  if (!Number.isFinite(target)) return null;
  const remainingMs = target - now;
  if (remainingMs <= 0) return null;
  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  return minutes > 0 ? `${hours}h${String(minutes).padStart(2, "0")}m` : `${hours}h`;
}

/** The agent's limit while it is still running, or null once it reset. */
export function activeProviderLimit(
  agent: Pick<Agent, "providerLimit"> | null | undefined,
  now: number,
): AgentProviderLimit | null {
  const limit = agent?.providerLimit;
  if (!limit) return null;
  const resetAt = Date.parse(limit.resetAt);
  return Number.isFinite(resetAt) && resetAt > now ? limit : null;
}

/** A reported reset more than a day after the limit began. */
const WEEKLY_LIMIT_MIN_SPAN_MS = 24 * 60 * 60_000;

/**
 * ControleOnline fork (#88): a provider limit whose reported reset is days
 * away is the account's weekly limit (the session limit lasts 5 hours).
 */
export function isWeeklyProviderLimit(limit: AgentProviderLimit | null | undefined): boolean {
  if (!limit || limit.kind !== "provider_limit" || !limit.reported || !limit.since) return false;
  const span = Date.parse(limit.resetAt) - Date.parse(limit.since);
  return Number.isFinite(span) && span > WEEKLY_LIMIT_MIN_SPAN_MS;
}

/** A short reset date for a weekly limit, such as "Dec 14, 12:00 AM". */
export function formatWeeklyLimitDate(resetAt: string): string {
  const date = new Date(resetAt);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : resetAt;
}

/**
 * Current time that re-renders the caller while a countdown runs: every second
 * in the last minute, otherwise every 30 seconds. Inactive callers never tick.
 */
export function useCountdownNow(resetAt: string | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!resetAt) return;
    const target = Date.parse(resetAt);
    if (!Number.isFinite(target)) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const current = Date.now();
      setNow(current);
      const remaining = target - current;
      if (remaining <= 0) return;
      timer = setTimeout(schedule, remaining <= 60_000 ? 1000 : Math.min(30_000, remaining - 59_000));
    };
    schedule();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [resetAt]);
  return now;
}
