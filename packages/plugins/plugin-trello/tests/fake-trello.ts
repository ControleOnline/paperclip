import type { TrelloRawAction, TrelloRawCard, TrelloRawList } from "../src/trello-client.js";

export const BOARD = "AbCd1234";
export const BOARD_ID = "board-1";
export const SERVICE_MEMBER = { id: "member-svc", username: "connector", fullName: "Connector" };

export const LISTS = {
  backlog: { id: "list-backlog", name: "Backlog" },
  ready: { id: "list-ready", name: "Ready" },
  doing: { id: "list-doing", name: "Doing" },
  review: { id: "list-review", name: "Review" },
  deploy: { id: "list-deploy", name: "Deploy" },
  done: { id: "list-done", name: "Done" },
} satisfies Record<string, TrelloRawList>;

export interface FakeRequest {
  method: string;
  path: string;
  url: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** An in-memory Trello board behind a fetch function. */
export class FakeTrello {
  lists: TrelloRawList[] = Object.values(LISTS).map((l) => ({ ...l, closed: false }));
  cards = new Map<string, TrelloRawCard>();
  actions: TrelloRawAction[] = [];
  requests: FakeRequest[] = [];
  moves: Array<{ cardId: string; listId: string }> = [];
  attachmentsPosted: Array<{ cardId: string; url: string; name: string }> = [];
  /** Status codes to answer the next requests with, in order (for rate-limit tests). */
  failures: Array<{ status: number; headers?: Record<string, string> }> = [];
  private seq = 0;

  constructor(private readonly now: () => Date) {}

  addCard(input: { id: string; idShort: number; name: string; list?: TrelloRawList; desc?: string; labels?: string[]; members?: Array<{ id: string; username: string; fullName: string }> }): TrelloRawCard {
    const card: TrelloRawCard = {
      id: input.id,
      idShort: input.idShort,
      idBoard: BOARD_ID,
      idList: (input.list ?? LISTS.backlog).id,
      name: input.name,
      desc: input.desc ?? "",
      url: `https://trello.com/c/${input.id}/${input.idShort}`,
      closed: false,
      labels: (input.labels ?? []).map((name, i) => ({ id: `label-${i}`, name })),
      members: input.members ?? [],
      attachments: [],
      dateLastActivity: this.now().toISOString(),
    };
    this.cards.set(card.id, card);
    return card;
  }

  move(cardId: string, list: TrelloRawList): void {
    const card = this.cards.get(cardId)!;
    card.idList = list.id;
    card.dateLastActivity = this.now().toISOString();
  }

  addComment(cardId: string, text: string, member: { id: string; username: string; fullName: string } = { id: "member-ana", username: "ana", fullName: "Ana Tester" }): TrelloRawAction {
    this.seq += 1;
    const action: TrelloRawAction = {
      id: `action-${this.seq}`,
      type: "commentCard",
      date: new Date(this.now().getTime() + this.seq).toISOString(),
      idMemberCreator: member.id,
      memberCreator: member,
      data: { text, card: { id: cardId } },
    };
    this.actions.push(action);
    return action;
  }

  postedComments(cardId: string): string[] {
    return this.actions.filter((a) => a.data?.card?.id === cardId && a.idMemberCreator === SERVICE_MEMBER.id).map((a) => a.data?.text ?? "");
  }

  writes(): FakeRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const path = parsed.pathname.replace(/^\/1/, "");
    this.requests.push({ method, path, url, authorization: headers.get("authorization"), body });
    const failure = this.failures.shift();
    if (failure) return json(failure.status, { message: "failure" }, failure.headers);
    if (!headers.get("authorization")?.startsWith("OAuth oauth_consumer_key=")) return json(401, { message: "unauthorized" });
    const q = parsed.searchParams;
    let m: RegExpExecArray | null;

    if ((m = /^\/boards\/([^/]+)\/lists$/.exec(path)) && method === "GET") {
      return m[1] === BOARD ? json(200, this.lists) : json(404, { message: "board not found" });
    }
    if ((m = /^\/boards\/([^/]+)\/cards$/.exec(path)) && method === "GET") {
      if (m[1] !== BOARD) return json(404, { message: "board not found" });
      return json(200, [...this.cards.values()].filter((c) => !c.closed && c.idBoard === BOARD_ID));
    }
    if ((m = /^\/boards\/([^/]+)\/actions$/.exec(path)) && method === "GET") {
      const since = q.get("since");
      const cardIds = new Set([...this.cards.values()].filter((c) => c.idBoard === BOARD_ID).map((c) => c.id));
      const list = this.actions.filter((a) => cardIds.has(a.data?.card?.id ?? "") && (!since || (a.date ?? "") > since));
      return json(200, [...list].reverse());
    }
    if ((m = /^\/cards\/([^/]+)\/actions\/comments$/.exec(path)) && method === "POST") {
      const action = this.addComment(m[1]!, String(body?.text ?? ""), SERVICE_MEMBER);
      return json(200, action);
    }
    if ((m = /^\/cards\/([^/]+)\/actions$/.exec(path)) && method === "GET") {
      return json(200, this.actions.filter((a) => a.data?.card?.id === m![1]).reverse());
    }
    if ((m = /^\/cards\/([^/]+)\/attachments$/.exec(path)) && method === "POST") {
      const card = this.cards.get(m[1]!);
      if (!card) return json(404, { message: "card not found" });
      const attachment = { id: `att-${this.attachmentsPosted.length + 1}`, name: String(body?.name), url: String(body?.url), mimeType: null };
      card.attachments = [...(card.attachments ?? []), attachment];
      this.attachmentsPosted.push({ cardId: card.id, url: attachment.url, name: attachment.name });
      return json(200, attachment);
    }
    if ((m = /^\/cards\/([^/]+)$/.exec(path))) {
      const card = this.cards.get(m[1]!);
      if (!card) return json(404, { message: "card not found" });
      if (method === "GET") return json(200, card);
      if (method === "PUT") {
        if (typeof body?.idList === "string") {
          card.idList = body.idList;
          this.moves.push({ cardId: card.id, listId: body.idList });
        }
        return json(200, card);
      }
    }
    return json(404, { message: `no fake route for ${method} ${path}` });
  };
}
