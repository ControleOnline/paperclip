/**
 * ControleOnline fork (#437, agents-brain-community#738): consecutive sync runs
 * rejected by GitHub (401/403) per company. The worker health used to be a fixed
 * "ok", so a token rotator outage kept the sync failing for hours unnoticed.
 */
export const AUTH_FAILURE_ERROR_THRESHOLD = 3;

export interface AuthFailureStreak {
  count: number;
  firstAt: string;
  lastAt: string;
  lastMessage: string;
}

export class AuthFailureTracker {
  private readonly streaks = new Map<string, AuthFailureStreak>();

  recordFailure(companyId: string, message: string, at: string): AuthFailureStreak {
    const prev = this.streaks.get(companyId);
    const next: AuthFailureStreak = prev
      ? { count: prev.count + 1, firstAt: prev.firstAt, lastAt: at, lastMessage: message }
      : { count: 1, firstAt: at, lastAt: at, lastMessage: message };
    this.streaks.set(companyId, next);
    return next;
  }

  /** A sync that GitHub did not reject ends the streak. */
  reset(companyId: string): void {
    this.streaks.delete(companyId);
  }

  health(): { status: "ok" | "degraded" | "error"; message: string; details?: Record<string, unknown> } {
    const entries = [...this.streaks.entries()];
    if (entries.length === 0) return { status: "ok", message: "GitHub Issues connector worker is running" };
    const worst = Math.max(...entries.map(([, s]) => s.count));
    const status = worst >= AUTH_FAILURE_ERROR_THRESHOLD ? "error" : "degraded";
    const summary = entries
      .map(([companyId, s]) => `${companyId}: ${s.count} sync(s) seguidos com credencial rejeitada desde ${s.firstAt}`)
      .join("; ");
    return {
      status,
      message: `GitHub rejeitou a credencial do sync (401/403): ${summary}. Verifique o rotador do token.`,
      details: { authFailures: Object.fromEntries(entries) },
    };
  }
}
