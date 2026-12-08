import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { CardLink, ConnectorHealth, LinkStatus, SyncError } from "./types.js";

export const LINK_ENTITY_TYPE = "trello-card-link";
export const STATE_NAMESPACE = "trello";
const MAX_TRANSITIONS = 50;
const MAX_KEYS = 500;
const MAX_ERRORS = 50;

type Ctx = Pick<PluginContext, "entities" | "state">;

export function linkEntityKey(board: string, cardId: string): string {
  return `${board}:${cardId}`;
}

function asLink(data: Record<string, unknown>): CardLink {
  return data as unknown as CardLink;
}

/** Card ↔ issue links of one board, stored as plugin entities plus an issue-scoped pointer. */
export class LinkStore {
  constructor(private readonly ctx: Ctx, private readonly companyId: string, private readonly board: string) {}

  async get(cardId: string): Promise<CardLink | null> {
    const rows = await this.ctx.entities.list({
      entityType: LINK_ENTITY_TYPE,
      scopeKind: "company",
      scopeId: this.companyId,
      externalId: linkEntityKey(this.board, cardId),
      limit: 1,
    });
    const row = rows[0];
    return row ? asLink(row.data) : null;
  }

  async getByIssue(issueId: string): Promise<CardLink | null> {
    const key = await this.ctx.state.get({ scopeKind: "issue", scopeId: issueId, namespace: STATE_NAMESPACE, stateKey: "link" });
    if (typeof key !== "string") return null;
    const rows = await this.ctx.entities.list({ entityType: LINK_ENTITY_TYPE, scopeKind: "company", scopeId: this.companyId, externalId: key, limit: 1 });
    const link = rows[0] ? asLink(rows[0].data) : null;
    return link && link.issueId === issueId && link.status !== "unlinked" ? link : null;
  }

  async list(limit = 1000, offset = 0): Promise<CardLink[]> {
    const rows = await this.ctx.entities.list({ entityType: LINK_ENTITY_TYPE, scopeKind: "company", scopeId: this.companyId, limit, offset });
    return rows.map((r) => asLink(r.data)).filter((l) => l.connectorInstanceId.includes(`:${this.board}:`));
  }

  async save(link: CardLink): Promise<CardLink> {
    link.importedCommentIds = link.importedCommentIds.slice(-MAX_KEYS);
    link.outboundKeys = link.outboundKeys.slice(-MAX_KEYS);
    link.transitions = link.transitions.slice(-MAX_TRANSITIONS);
    const key = linkEntityKey(this.board, link.cardId);
    await this.ctx.entities.upsert({
      entityType: LINK_ENTITY_TYPE,
      scopeKind: "company",
      scopeId: this.companyId,
      externalId: key,
      title: link.cardKey,
      status: link.status,
      data: link as unknown as Record<string, unknown>,
    });
    await this.ctx.state.set({ scopeKind: "issue", scopeId: link.issueId, namespace: STATE_NAMESPACE, stateKey: "link" }, key);
    return link;
  }
}

export function transitionLink(link: CardLink, to: LinkStatus, cause: string, at: string, detail: string | null = null): void {
  if (link.status !== to) link.transitions.push({ at, from: link.status, to, cause });
  link.status = to;
  link.statusDetail = detail;
}

export function emptyHealth(connectorInstanceId: string): ConnectorHealth {
  return { connectorInstanceId, lastPollAt: null, pollCursor: null, status: "healthy", lastError: null, warnings: [], errors: [] };
}

export class HealthStore {
  constructor(private readonly ctx: Ctx, private readonly companyId: string, private readonly connectorInstanceId: string) {}

  private key() {
    return { scopeKind: "company" as const, scopeId: this.companyId, namespace: STATE_NAMESPACE, stateKey: `health:${this.connectorInstanceId}` };
  }

  async read(): Promise<ConnectorHealth> {
    const value = await this.ctx.state.get(this.key());
    return value && typeof value === "object" ? { ...emptyHealth(this.connectorInstanceId), ...(value as ConnectorHealth) } : emptyHealth(this.connectorInstanceId);
  }

  async write(health: ConnectorHealth): Promise<void> {
    health.errors = health.errors.slice(-MAX_ERRORS);
    health.warnings = [...new Set(health.warnings)].slice(-MAX_ERRORS);
    await this.ctx.state.set(this.key(), health);
  }
}

export function recordError(health: ConnectorHealth, error: SyncError): void {
  health.errors.push(error);
  health.lastError = error;
  health.status = error.category === "provider_auth" || error.category === "config_invalid" ? "error" : "degraded";
}
