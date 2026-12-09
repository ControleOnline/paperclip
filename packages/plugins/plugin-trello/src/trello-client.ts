import type { ErrorCategory } from "./types.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const TRELLO_API = "https://api.trello.com/1";

/** Trello allows 100 requests per 10 seconds per token; stay a little below it. */
export const TOKEN_LIMIT = 90;
export const TOKEN_WINDOW_MS = 10_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 30_000;
/**
 * ControleOnline fork (#81): a read that times out or gets a 5xx is retried
 * this many times, waiting TRANSIENT_RETRY_BASE_MS, then twice that, so one
 * slow Trello response does not fail the whole sync cycle.
 */
export const MAX_TRANSIENT_READ_RETRIES = 2;
export const TRANSIENT_RETRY_BASE_MS = 500;

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

export class TrelloError extends Error {
  readonly category: ErrorCategory;
  readonly status: number | null;

  constructor(category: ErrorCategory, message: string, status: number | null = null) {
    super(message);
    this.name = "TrelloError";
    this.category = category;
    this.status = status;
  }
}

export interface RateLimiterClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: RateLimiterClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Sliding-window limiter: at most `limit` requests start in any `windowMs`. */
export class RateLimiter {
  private readonly starts: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly limit = TOKEN_LIMIT,
    readonly windowMs = TOKEN_WINDOW_MS,
    private readonly clock: RateLimiterClock = realClock,
  ) {}

  acquire(): Promise<void> {
    const turn = this.queue.then(() => this.take());
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async take(): Promise<void> {
    for (;;) {
      const now = this.clock.now();
      while (this.starts.length > 0 && now - this.starts[0]! >= this.windowMs) this.starts.shift();
      if (this.starts.length < this.limit) {
        this.starts.push(now);
        return;
      }
      await this.clock.sleep(this.starts[0]! + this.windowMs - now);
    }
  }
}

const limiters = new Map<string, RateLimiter>();

/** One limiter per token, shared by every company and engine that uses it (kept in memory only). */
export function limiterFor(token: string, clock?: RateLimiterClock): RateLimiter {
  let limiter = limiters.get(token);
  if (!limiter) {
    limiter = new RateLimiter(TOKEN_LIMIT, TOKEN_WINDOW_MS, clock);
    limiters.set(token, limiter);
  }
  return limiter;
}

export interface TrelloRawList {
  id: string;
  name: string;
  closed?: boolean;
}

export interface TrelloRawLabel {
  id?: string;
  name?: string;
  color?: string | null;
}

export interface TrelloRawMember {
  id: string;
  username?: string;
  fullName?: string;
}

export interface TrelloRawAttachment {
  id: string;
  name?: string;
  url?: string;
  mimeType?: string | null;
}

export interface TrelloRawCard {
  id: string;
  idShort?: number;
  idBoard?: string;
  idList: string;
  name?: string;
  desc?: string;
  url?: string;
  shortUrl?: string;
  closed?: boolean;
  due?: string | null;
  dateLastActivity?: string;
  labels?: TrelloRawLabel[];
  members?: TrelloRawMember[];
  attachments?: TrelloRawAttachment[];
}

export interface TrelloRawAction {
  id: string;
  type: string;
  date?: string;
  idMemberCreator?: string;
  memberCreator?: TrelloRawMember;
  data?: { text?: string; card?: { id?: string; idShort?: number; shortLink?: string } };
}

const CARD_FIELDS = "id,idShort,idBoard,idList,name,desc,url,shortUrl,closed,due,dateLastActivity,labels";
const CARD_NESTED = "members=true&member_fields=id,username,fullName&attachments=true&attachment_fields=id,name,url,mimeType";

export interface TrelloClientOptions {
  apiKey: string;
  apiToken: string;
  fetch: FetchLike;
  limiter?: RateLimiter;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

export class TrelloClient {
  private readonly authorization: string;
  private readonly limiter: RateLimiter;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;

  constructor(private readonly options: TrelloClientOptions) {
    // Credentials go in the Authorization header, never in the URL, so they stay out of logs.
    this.authorization = `OAuth oauth_consumer_key="${options.apiKey}", oauth_token="${options.apiToken}"`;
    this.limiter = options.limiter ?? limiterFor(options.apiToken);
    this.sleep = options.sleep ?? realClock.sleep;
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? TRELLO_API);
  }

  private async request<T>(method: string, path: string, body?: Record<string, unknown>, allow404 = false): Promise<T | null> {
    const url = `${this.baseUrl}${path}`;
    let transientRetries = 0;
    const retryTransient = async () => {
      if (method !== "GET" || transientRetries >= MAX_TRANSIENT_READ_RETRIES) return false;
      await this.sleep(TRANSIENT_RETRY_BASE_MS * 2 ** transientRetries);
      transientRetries += 1;
      return true;
    };
    for (let attempt = 0; ; attempt += 1) {
      await this.limiter.acquire();
      let response: Response;
      try {
        response = await this.options.fetch(url, {
          method,
          headers: {
            Authorization: this.authorization,
            Accept: "application/json",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        if (await retryTransient()) continue;
        throw new TrelloError("provider_request", `${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : TOKEN_WINDOW_MS;
        await this.sleep(Math.min(wait, MAX_RETRY_WAIT_MS));
        continue;
      }
      if (response.status === 429) throw new TrelloError("provider_rate_limited", `${method} ${path}: Trello rate limit reached`, 429);
      if (response.status === 401 || response.status === 403) {
        throw new TrelloError("provider_auth", `Trello rejected the API key or token (${response.status}) on ${method} ${path}`, response.status);
      }
      if (response.status === 404 && allow404) return null;
      if (response.status >= 500 && await retryTransient()) continue;
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new TrelloError("provider_status", `${method} ${path} returned ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`, response.status);
      }
      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new TrelloError("provider_payload", `${method} ${path} returned invalid JSON`);
      }
    }
  }

  private async get<T>(path: string): Promise<T> {
    const value = await this.request<T>("GET", path);
    if (value === null) throw new TrelloError("provider_payload", `GET ${path} returned no body`);
    return value;
  }

  async getLists(board: string): Promise<TrelloRawList[]> {
    return this.get<TrelloRawList[]>(`/boards/${encodeURIComponent(board)}/lists?filter=all&fields=id,name,closed`);
  }

  async getOpenCards(board: string): Promise<TrelloRawCard[]> {
    return this.get<TrelloRawCard[]>(`/boards/${encodeURIComponent(board)}/cards?filter=open&fields=${CARD_FIELDS}&${CARD_NESTED}`);
  }

  /** The card, or null when it was deleted or the token cannot see it. */
  async getCard(cardId: string): Promise<TrelloRawCard | null> {
    return this.request<TrelloRawCard>("GET", `/cards/${encodeURIComponent(cardId)}?fields=${CARD_FIELDS}&${CARD_NESTED}`, undefined, true);
  }

  async getCardComments(cardId: string): Promise<TrelloRawAction[]> {
    return this.get<TrelloRawAction[]>(`/cards/${encodeURIComponent(cardId)}/actions?filter=commentCard&limit=1000`);
  }

  /** Comments on any card of the board since the given time, oldest first. */
  async getBoardComments(board: string, since: string | null): Promise<TrelloRawAction[]> {
    const query = `filter=commentCard&limit=1000${since ? `&since=${encodeURIComponent(since)}` : ""}`;
    const actions = await this.get<TrelloRawAction[]>(`/boards/${encodeURIComponent(board)}/actions?${query}`);
    return [...actions].reverse();
  }

  async moveCard(cardId: string, listId: string): Promise<void> {
    await this.request("PUT", `/cards/${encodeURIComponent(cardId)}`, { idList: listId, pos: "top" });
  }

  async addComment(cardId: string, text: string): Promise<string | null> {
    const action = await this.request<{ id?: string }>("POST", `/cards/${encodeURIComponent(cardId)}/actions/comments`, { text });
    return action?.id ?? null;
  }

  async addLinkAttachment(cardId: string, url: string, name: string): Promise<void> {
    await this.request("POST", `/cards/${encodeURIComponent(cardId)}/attachments`, { url, name });
  }
}
