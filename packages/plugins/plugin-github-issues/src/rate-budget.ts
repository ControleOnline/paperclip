/**
 * paperclip#435: the GraphQL budget of the GitHub App installation (shared
 * with every agent run that uses the same installation) ran out before the
 * hourly reset, and each sync that hit the refusal skipped admission,
 * hand-off and Working refill. The board is now read over REST (core budget);
 * GraphQL is kept for column moves. This budget remembers what GitHub said:
 *
 * - a refusal (primary, secondary or GraphQL RATE_LIMITED) blocks that
 *   resource until the time GitHub gave (retry-after / reset), so the plugin
 *   stops knocking instead of failing every call until the reset;
 * - the remaining points of each resource, read from the response headers, so
 *   optional GraphQL reads stop at a reserve kept for column moves;
 * - what each operation of the plugin spent, so the health and the sync log
 *   show who consumes the budget.
 *
 * One budget per company connector, shared by every client the worker builds
 * (the sync and the webhooks spend the same installation budget).
 */

/** GraphQL points kept for column moves: optional GraphQL reads stop below this. */
export const GRAPHQL_RESERVE_POINTS = 500;
/** Wait after a refusal that named no time (GitHub asks for at least a minute on a secondary limit). */
export const DEFAULT_REFUSAL_WAIT_SECONDS = 60;
/** Upper bound of a single backoff, so a bad header cannot park the connector for hours. */
export const MAX_REFUSAL_WAIT_SECONDS = 3600;

export type RateResource = "core" | "graphql" | "search" | string;

export interface ResourceState {
  limit: number | null;
  remaining: number | null;
  /** Epoch seconds of the next reset, as GitHub reports it. */
  resetAt: number | null;
}

export interface OperationUsage {
  requests: number;
  /** GraphQL points (rateLimit.cost) when known; REST calls count 1 each. */
  cost: number;
  refused: number;
}

export interface BudgetReport {
  since: string;
  resources: Record<string, ResourceState & { blockedUntil: string | null }>;
  byResource: Record<string, OperationUsage>;
  byOperation: Record<string, OperationUsage>;
}

function emptyUsage(): OperationUsage {
  return { requests: 0, cost: 0, refused: 0 };
}

export function resourceOfUrl(url: string): RateResource {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    // relative or malformed: classify by the text
  }
  if (/\/graphql$/.test(path)) return "graphql";
  if (/\/search\//.test(path)) return "search";
  return "core";
}

export class RateBudget {
  private readonly blockedUntil = new Map<string, number>();
  private readonly resources = new Map<string, ResourceState>();
  private byResource = new Map<string, OperationUsage>();
  private byOperation = new Map<string, OperationUsage>();
  private since: number;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.since = now();
  }

  /** The budget's clock (the worker's clock), in epoch milliseconds. */
  nowMs(): number {
    return this.now();
  }

  /** Milliseconds left on a refusal of this resource; 0 when it may be called. */
  blockedFor(resource: RateResource): number {
    const until = this.blockedUntil.get(resource);
    if (until === undefined) return 0;
    const left = until - this.now();
    if (left <= 0) {
      this.blockedUntil.delete(resource);
      return 0;
    }
    return left;
  }

  /** GitHub refused a call: the resource waits the time it gave (or the default). */
  refuse(resource: RateResource, waitSeconds: number | null): number {
    const seconds = Math.min(MAX_REFUSAL_WAIT_SECONDS, waitSeconds !== null && Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds : DEFAULT_REFUSAL_WAIT_SECONDS);
    const until = this.now() + seconds * 1000;
    this.blockedUntil.set(resource, Math.max(until, this.blockedUntil.get(resource) ?? 0));
    const state = this.resources.get(resource);
    if (state) state.remaining = 0;
    return seconds;
  }

  /** Reads the x-ratelimit-* headers of any GitHub response. */
  observe(headers: Headers, fallback: RateResource): void {
    const resource = headers.get("x-ratelimit-resource") || fallback;
    const num = (name: string) => {
      const raw = headers.get(name);
      if (raw === null || raw === "") return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    };
    const remaining = num("x-ratelimit-remaining");
    if (remaining === null) return;
    this.resources.set(resource, { limit: num("x-ratelimit-limit"), remaining, resetAt: num("x-ratelimit-reset") });
  }

  /** Sets the GraphQL state from a query's rateLimit { cost remaining resetAt } block. */
  observeGraphql(rate: { remaining?: number; resetAt?: string; limit?: number } | null | undefined): void {
    if (!rate || typeof rate.remaining !== "number") return;
    const resetMs = rate.resetAt ? Date.parse(rate.resetAt) : Number.NaN;
    const previous = this.resources.get("graphql");
    this.resources.set("graphql", {
      limit: typeof rate.limit === "number" ? rate.limit : previous?.limit ?? null,
      remaining: rate.remaining,
      resetAt: Number.isNaN(resetMs) ? previous?.resetAt ?? null : Math.floor(resetMs / 1000),
    });
  }

  /**
   * True when the last known remaining of the resource is below the reserve
   * and its window has not reset yet. Unknown = not below (nothing read yet).
   */
  belowReserve(resource: RateResource, reserve: number): boolean {
    const state = this.resources.get(resource);
    if (!state || state.remaining === null) return false;
    if (state.resetAt !== null && state.resetAt * 1000 <= this.now()) return false;
    return state.remaining < reserve;
  }

  state(resource: RateResource): ResourceState | null {
    const state = this.resources.get(resource);
    return state ? { ...state } : null;
  }

  record(resource: RateResource, operation: string, cost = 1, refused = false): void {
    for (const [map, key] of [[this.byResource, resource], [this.byOperation, operation]] as const) {
      const usage = map.get(key) ?? emptyUsage();
      usage.requests += 1;
      usage.cost += cost;
      if (refused) usage.refused += 1;
      map.set(key, usage);
    }
  }

  /** Adds GraphQL points to an operation already counted by record(). */
  addCost(resource: RateResource, operation: string, extra: number): void {
    if (!(extra > 0)) return;
    for (const [map, key] of [[this.byResource, resource], [this.byOperation, operation]] as const) {
      const usage = map.get(key) ?? emptyUsage();
      usage.cost += extra;
      map.set(key, usage);
    }
  }

  /** What was spent since the last report (or creation), then starts a new window. */
  report(reset = true): BudgetReport {
    const resources: BudgetReport["resources"] = {};
    for (const [name, state] of this.resources) {
      const left = this.blockedFor(name);
      resources[name] = { ...state, blockedUntil: left > 0 ? new Date(this.now() + left).toISOString() : null };
    }
    for (const name of this.blockedUntil.keys()) {
      if (resources[name]) continue;
      const left = this.blockedFor(name);
      if (left > 0) resources[name] = { limit: null, remaining: 0, resetAt: null, blockedUntil: new Date(this.now() + left).toISOString() };
    }
    const out: BudgetReport = {
      since: new Date(this.since).toISOString(),
      resources,
      byResource: Object.fromEntries(this.byResource),
      byOperation: Object.fromEntries([...this.byOperation].sort((a, b) => b[1].cost - a[1].cost)),
    };
    if (reset) {
      this.byResource = new Map();
      this.byOperation = new Map();
      this.since = this.now();
    }
    return out;
  }
}
