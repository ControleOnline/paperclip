import type { AdfNode } from "../src/adf.js";
import { adfCommentProblems } from "./adf-schema.js";

export const SITE = "https://example.atlassian.net";
export const CLOUD_ID = "cloud-1";
export const SERVICE_ACCOUNT = "svc-account";

export interface FakeStatus {
  id: string;
  name: string;
  categoryKey: "new" | "indeterminate" | "done";
}

export interface FakeIssue {
  id: string;
  key: string;
  fields: Record<string, unknown>;
}

export interface FakeComment {
  id: string;
  author: { accountId: string; displayName: string; accountType?: string };
  body: unknown;
  created: string;
  updated: string;
}

export interface FakeRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: unknown;
}

export const STATUSES = {
  selected: { id: "10007", name: "Selected for Development", categoryKey: "new" },
  inProgress: { id: "3", name: "In Progress", categoryKey: "indeterminate" },
  testing: { id: "10010", name: "Testing", categoryKey: "indeterminate" },
  review: { id: "10011", name: "Review", categoryKey: "indeterminate" },
  done: { id: "10001", name: "Done", categoryKey: "done" },
  backlog: { id: "10000", name: "Backlog", categoryKey: "new" },
} satisfies Record<string, FakeStatus>;

export function doc(...content: AdfNode[]): AdfNode {
  return { type: "doc", content } as AdfNode;
}

export function para(text: string): AdfNode {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function statusField(status: FakeStatus) {
  return { id: status.id, name: status.name, statusCategory: { key: status.categoryKey } };
}

let clock = Date.parse("2026-12-01T10:00:00.000Z");

function tick(): string {
  clock += 60_000;
  return new Date(clock).toISOString().replace("Z", "+0000");
}

export class FakeJira {
  issues = new Map<string, FakeIssue>();
  comments = new Map<string, FakeComment[]>();
  /** When set, POST comment answers 400 with this body. */
  commentRejection: { errorMessages?: string[]; errors?: Record<string, string> } | null = null;
  requests: FakeRequest[] = [];
  remoteLinks: Array<{ issueId: string; globalId: string; url: string }> = [];
  transitionsApplied: Array<{ issueId: string; transitionId: string }> = [];
  candidates: (issue: FakeIssue) => boolean = () => true;
  pageSize = 50;
  private commentSeq = 100;

  addIssue(input: {
    id: string;
    key: string;
    summary: string;
    description?: unknown;
    status?: FakeStatus;
    labels?: string[];
    assignee?: { accountId: string; displayName: string } | null;
    priority?: string;
    attachments?: Array<{ id: string; filename: string; mimeType?: string }>;
    extra?: Record<string, unknown>;
  }): FakeIssue {
    const issue: FakeIssue = {
      id: input.id,
      key: input.key,
      fields: {
        summary: input.summary,
        description: input.description ?? null,
        status: statusField(input.status ?? STATUSES.selected),
        priority: { name: input.priority ?? "High" },
        assignee: input.assignee ?? null,
        labels: input.labels ?? [],
        issuelinks: [],
        attachment: (input.attachments ?? []).map((a) => ({
          id: a.id,
          filename: a.filename,
          mimeType: a.mimeType ?? "application/octet-stream",
          size: 10,
          content: `${SITE}/rest/api/3/attachment/content/${a.id}`,
        })),
        issuetype: { name: "Story" },
        project: { key: input.key.split("-")[0] },
        components: [],
        parent: null,
        created: tick(),
        updated: tick(),
        ...(input.extra ?? {}),
      },
    };
    this.issues.set(issue.id, issue);
    this.comments.set(issue.id, []);
    return issue;
  }

  setStatus(issueId: string, status: FakeStatus): void {
    const issue = this.must(issueId);
    issue.fields.status = statusField(status);
    issue.fields.updated = tick();
  }

  touch(issueId: string, fields: Record<string, unknown>): void {
    const issue = this.must(issueId);
    Object.assign(issue.fields, fields);
    issue.fields.updated = tick();
  }

  addComment(issueId: string, author: { accountId: string; displayName: string; accountType?: string }, body: unknown): FakeComment {
    const comment: FakeComment = { id: String(++this.commentSeq), author, body, created: tick(), updated: tick() };
    this.comments.get(issueId)?.push(comment);
    this.must(issueId).fields.updated = tick();
    return comment;
  }

  writes(): FakeRequest[] {
    return this.requests.filter((r) => r.method !== "GET" && !r.url.includes("/search/jql"));
  }

  postedComments(issueId: string): FakeComment[] {
    return (this.comments.get(issueId) ?? []).filter((c) => c.author.accountId === SERVICE_ACCOUNT);
  }

  private must(issueId: string): FakeIssue {
    const issue = this.issues.get(issueId);
    if (!issue) throw new Error(`fake issue ${issueId} missing`);
    return issue;
  }

  private transitionsFor(): Array<{ id: string; name: string; to: { id: string; name: string } }> {
    return [
      { id: "21", name: "Start", to: { id: STATUSES.inProgress.id, name: STATUSES.inProgress.name } },
      { id: "31", name: "Send to test", to: { id: STATUSES.testing.id, name: STATUSES.testing.name } },
      { id: "41", name: "Close", to: { id: STATUSES.done.id, name: STATUSES.done.name } },
    ];
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, url, authorization: headers.Authorization ?? null, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (!headers.Authorization) return json({ errorMessages: ["unauthorized"] }, 401);

    if (url === "https://api.atlassian.com/oauth/token/accessible-resources") return json([{ id: "other", url: "https://other.atlassian.net" }, { id: CLOUD_ID, url: SITE }]);
    if (url === "https://api.atlassian.com/me") return json({ account_id: SERVICE_ACCOUNT, name: "Paperclip Bot" });

    const path = url.replace(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`, "").replace(SITE, "");
    if (path === "/rest/api/3/myself") return json({ accountId: SERVICE_ACCOUNT, displayName: "Paperclip Bot" });

    if (path === "/rest/api/3/search/jql" && method === "POST") {
      const jql = String(body?.jql ?? "");
      let pool: FakeIssue[];
      const inList = /id in \(([\d,]+)\)/.exec(jql);
      const single = /AND id = (\d+)/.exec(jql);
      if (inList) {
        const ids = new Set((inList[1] ?? "").split(","));
        pool = [...this.issues.values()].filter((i) => ids.has(i.id));
      } else {
        pool = [...this.issues.values()].filter(this.candidates);
        if (single) pool = pool.filter((i) => i.id === single[1]);
      }
      const offset = Number(body?.nextPageToken ?? 0);
      const page = pool.slice(offset, offset + this.pageSize);
      const isLast = offset + this.pageSize >= pool.length;
      return json({ issues: structuredClone(page), isLast, ...(isLast ? {} : { nextPageToken: String(offset + this.pageSize) }) });
    }

    const issueMatch = /^\/rest\/api\/3\/issue\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (issueMatch) {
      const issue = this.issues.get(decodeURIComponent(issueMatch[1] ?? ""));
      if (!issue) return json({ errorMessages: ["not found"] }, 404);
      const sub = issueMatch[2];
      if (!sub && method === "GET") return json(structuredClone(issue));
      if (sub === "/comment" && method === "GET") {
        const all = this.comments.get(issue.id) ?? [];
        return json({ comments: structuredClone(all), total: all.length, startAt: 0 });
      }
      if (sub === "/comment" && method === "POST") {
        if (this.commentRejection) return json(this.commentRejection, 400);
        // Like Jira Cloud (#112): a body outside the ADF schema fails the whole comment.
        const problems = adfCommentProblems(body.body);
        if (problems.length > 0) return json({ errorMessages: ["INVALID_INPUT"], errors: { comment: "INVALID_INPUT" }, problems }, 400);
        const comment = this.addComment(issue.id, { accountId: SERVICE_ACCOUNT, displayName: "Paperclip Bot" }, body.body);
        return json({ id: comment.id }, 201);
      }
      if (sub === "/transitions" && method === "GET") return json({ transitions: this.transitionsFor() });
      if (sub === "/transitions" && method === "POST") {
        const t = this.transitionsFor().find((x) => x.id === body.transition.id);
        if (!t) return json({ errorMessages: ["bad transition"] }, 400);
        const status = Object.values(STATUSES).find((s) => s.id === t.to.id);
        if (status) this.setStatus(issue.id, status);
        this.transitionsApplied.push({ issueId: issue.id, transitionId: t.id });
        return new Response(null, { status: 204 });
      }
      if (sub === "/remotelink" && method === "POST") {
        this.remoteLinks.push({ issueId: issue.id, globalId: body.globalId, url: body.object.url });
        return json({ id: 1 }, 201);
      }
    }
    return json({ errorMessages: [`unhandled ${method} ${path}`] }, 404);
  };
}
