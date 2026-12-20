export const PROVIDER_KEY = "trello";

export type SyncMode = "import_only" | "bidirectional";

export type ReopenPolicy = "reopen"; // #278: one task per external issue; reopening always reopens the same task
/** pointer: the issue only points at the Trello card. full: it copies the description and comments. */
export type ImportBody = "pointer" | "full";

/** active: syncing. archived: the card is archived. missing: deleted or no longer on the board. */
export type LinkStatus = "healthy" | "paused" | "unlinked" | "archived" | "missing";

export type RoutingRuleKind = "label" | "list" | "member" | "default_route" | "triage_fallback";

export type ErrorCategory =
  | "provider_auth"
  | "provider_rate_limited"
  | "provider_request"
  | "provider_status"
  | "provider_payload"
  | "config_invalid";

export interface TrelloMember {
  id: string;
  username: string | null;
  fullName: string | null;
}

export interface ExternalAttachment {
  id: string;
  name: string;
  url: string;
  mimeType: string | null;
}

/** A Trello card, normalized. */
export interface ExternalCard {
  providerKey: string;
  cardId: string;
  boardId: string | null;
  /** "#<idShort>": the number Trello shows on the card. */
  cardKey: string;
  title: string;
  description: string | null;
  listId: string;
  listName: string;
  labels: string[];
  members: TrelloMember[];
  attachments: ExternalAttachment[];
  url: string | null;
  dueAt: string | null;
  closed: boolean;
  updatedAt: string | null;
}

export interface ExternalComment {
  externalCommentId: string;
  cardId: string;
  author: TrelloMember;
  body: string;
  url: string | null;
  createdAt: string | null;
}

export interface HandoffEntry {
  issueId: string;
  endedAt: string;
  cause: string;
}

export interface BaseSnapshot {
  title: string;
  /** Hash of the card content last copied into the issue. */
  externalHash: string;
  /** Hash of the issue description the connector last wrote. */
  paperclipDescriptionHash: string;
  /** Paperclip status last projected (or observed) by the connector. */
  paperclipStatus: string;
}

/** Card ↔ issue link, kept in plugin state. */
export interface CardLink {
  id: string;
  providerKey: string;
  connectorInstanceId: string;
  companyId: string;
  projectId: string | null;
  goalId: string | null;
  issueId: string;
  handoffHistory: HandoffEntry[];
  boardId: string | null;
  cardId: string;
  cardKey: string;
  cardUrl: string | null;
  /** The list the card was in when the connector last saw (or moved) it. */
  listId: string;
  listName: string;
  originSide: "external" | "manual_link";
  syncMode: SyncMode;
  baseSnapshot: BaseSnapshot;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  lastWakeAt: string | null;
  status: LinkStatus;
  statusBeforePause: LinkStatus | null;
  statusDetail: string | null;
  /** labels: the card's labels the last routing saw (#131), normalized and sorted. */
  routing: { ruleKind: RoutingRuleKind; agentId: string; labels?: string };
  importedCommentIds: string[];
  outboundKeys: string[];
  transitions: Array<{ at: string; from: LinkStatus; to: LinkStatus; cause: string }>;
}

export interface SyncError {
  category: ErrorCategory;
  message: string;
  at: string;
}

export interface ConnectorHealth {
  connectorInstanceId: string;
  lastPollAt: string | null;
  /** Start of the last successful poll; board comments are read from here (minus the overlap). */
  pollCursor: string | null;
  status: "healthy" | "degraded" | "error";
  lastError: SyncError | null;
  warnings: string[];
  errors: SyncError[];
}
