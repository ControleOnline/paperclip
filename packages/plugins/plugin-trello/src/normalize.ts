import { normalizeName } from "./config.js";
import type { TrelloRawAction, TrelloRawCard, TrelloRawList, TrelloRawMember } from "./trello-client.js";
import { PROVIDER_KEY, type ExternalCard, type ExternalComment, type TrelloMember } from "./types.js";

function s(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function iso(value: unknown): string | null {
  const raw = s(value);
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function memberFrom(raw: TrelloRawMember | undefined, fallbackId: string | undefined): TrelloMember {
  return { id: raw?.id ?? fallbackId ?? "unknown", username: s(raw?.username), fullName: s(raw?.fullName) };
}

export function memberName(member: TrelloMember): string {
  return member.fullName ?? member.username ?? "Trello user";
}

export class ListIndex {
  private readonly byId = new Map<string, TrelloRawList>();

  constructor(lists: TrelloRawList[]) {
    for (const list of lists) this.byId.set(list.id, list);
  }

  name(listId: string): string {
    return this.byId.get(listId)?.name ?? listId;
  }

  /** Resolves a configured list (ID or name, any case) to an open list of the board. */
  resolve(wanted: string): TrelloRawList | null {
    const direct = this.byId.get(wanted);
    if (direct) return direct;
    const w = normalizeName(wanted);
    const open = [...this.byId.values()].filter((l) => !l.closed);
    return open.find((l) => normalizeName(l.name) === w) ?? [...this.byId.values()].find((l) => normalizeName(l.name) === w) ?? null;
  }
}

/** True when the list (by ID or name) is one of the configured status lists. */
export function listMatches(statuses: string[], listId: string, listName: string): boolean {
  return statuses.includes(normalizeName(listId)) || statuses.includes(normalizeName(listName));
}

export function normalizeCard(raw: TrelloRawCard, lists: ListIndex): ExternalCard {
  return {
    providerKey: PROVIDER_KEY,
    cardId: raw.id,
    boardId: s(raw.idBoard),
    cardKey: typeof raw.idShort === "number" ? `#${raw.idShort}` : raw.id,
    title: s(raw.name?.trim()) ?? raw.id,
    description: s(raw.desc?.trim()),
    listId: raw.idList,
    listName: lists.name(raw.idList),
    labels: (raw.labels ?? []).map((l) => s(l.name)).filter((n): n is string => n !== null).map(normalizeName),
    members: (raw.members ?? []).map((m) => memberFrom(m, m.id)),
    attachments: (raw.attachments ?? []).flatMap((a) => {
      const url = s(a.url);
      return url ? [{ id: a.id, name: s(a.name) ?? "attachment", url, mimeType: s(a.mimeType) }] : [];
    }),
    url: s(raw.url) ?? s(raw.shortUrl),
    dueAt: iso(raw.due),
    closed: raw.closed === true,
    updatedAt: iso(raw.dateLastActivity),
  };
}

export function normalizeComment(raw: TrelloRawAction, cardUrl: string | null): ExternalComment | null {
  const cardId = s(raw.data?.card?.id);
  if (raw.type !== "commentCard" || !cardId) return null;
  return {
    externalCommentId: raw.id,
    cardId,
    author: memberFrom(raw.memberCreator, raw.idMemberCreator),
    body: raw.data?.text ?? "",
    url: cardUrl ? `${cardUrl}#comment-${raw.id}` : null,
    createdAt: iso(raw.date),
  };
}
