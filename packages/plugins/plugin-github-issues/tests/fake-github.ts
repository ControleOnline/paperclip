export const API = "https://api.github.com";
export const OWNER = "acme";
export const REPO = "acme/app";
export const SERVICE_LOGIN = "paperclip-bot";

export interface FakeIssue {
  id: number;
  node_id: string;
  number: number;
  repo: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: string | null;
  labels: string[];
  assignees: string[];
  updated_at: string;
  created_at: string;
  pull_request?: boolean;
  /** #311: login that opened the issue (absent = no user in the payload). */
  author?: string;
  /** #311: REST id of the parent, when the issue is a sub-issue. */
  parentId?: number;
}

export interface FakeComment {
  id: number;
  issueId: number;
  login: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export interface FakeRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: unknown;
}

export class FakeGitHub {
  issues = new Map<number, FakeIssue>();
  comments: FakeComment[] = [];
  requests: FakeRequest[] = [];
  columns = new Map<string, string>();
  projectOptions = [{ id: "opt-ready", name: "Ready" }, { id: "opt-review", name: "In review" }, { id: "opt-done", name: "Done" }];
  columnMoves: Array<{ itemId: string; optionId: string }> = [];
  projectAdds: string[] = [];
  pageSize = 100;
  viewerForbidden = false;
  /** #266: renamed repositories, old "owner/name" to new; old paths answer a redirect. */
  renames = new Map<string, string>();
  /** #266: where a renamed repository redirects to (another origin is refused by the client). */
  redirectOrigin = API;
  private seq = 1000;
  private bump = 0;

  constructor(private readonly now: () => number = () => Date.parse("2026-12-01T10:00:00.000Z")) {}

  private tick(): string {
    this.bump += 1;
    return new Date(this.now() + this.bump).toISOString();
  }

  addIssue(input: { number: number; title: string; body?: string | null; labels?: string[]; assignees?: string[]; repo?: string; state?: "open" | "closed"; pullRequest?: boolean; author?: string; createdAt?: string }): FakeIssue {
    const natural = 500000 + input.number;
    const id = this.issues.has(natural) ? 700000 + (this.seq += 1) : natural;
    const issue: FakeIssue = {
      id,
      node_id: `I_${id}`,
      number: input.number,
      repo: input.repo ?? REPO,
      title: input.title,
      body: input.body ?? null,
      state: input.state ?? "open",
      state_reason: null,
      labels: input.labels ?? [],
      assignees: input.assignees ?? [],
      created_at: input.createdAt ?? this.tick(),
      updated_at: this.tick(),
      ...(input.pullRequest ? { pull_request: true } : {}),
      ...(input.author ? { author: input.author } : {}),
    };
    this.issues.set(id, issue);
    return issue;
  }

  touch(number: number, patch: Partial<FakeIssue>, repo = REPO): void {
    const issue = this.byNumber(repo, number);
    Object.assign(issue, patch);
    issue.updated_at = this.tick();
  }

  setColumn(number: number, column: string | null, repo = REPO): void {
    const issue = this.byNumber(repo, number);
    if (column === null) this.columns.delete(issue.node_id);
    else this.columns.set(issue.node_id, column);
  }

  addComment(number: number, login: string, body: string, repo = REPO): FakeComment {
    const issue = this.byNumber(repo, number);
    const comment = { id: ++this.seq, issueId: issue.id, login, body, created_at: this.tick(), updated_at: this.tick() };
    this.comments.push(comment);
    issue.updated_at = this.tick();
    return comment;
  }

  postedComments(number: number, repo = REPO): FakeComment[] {
    const issue = this.byNumber(repo, number);
    return this.comments.filter((c) => c.issueId === issue.id && c.login === SERVICE_LOGIN);
  }

  /** Repository files served by the contents API, keyed by "owner/repo/path". */
  files = new Map<string, string>();

  writes(): FakeRequest[] {
    return this.requests.filter((r) => r.method !== "GET" && !(r.url.endsWith("/graphql") && !String((r.body as { query?: string })?.query ?? "").startsWith("mutation")));
  }

  byNumber(repo: string, number: number): FakeIssue {
    const issue = [...this.issues.values()].find((i) => i.repo === repo && i.number === number);
    if (!issue) throw new Error(`fake issue ${repo}#${number} missing`);
    return issue;
  }

  private render(issue: FakeIssue) {
    return {
      id: issue.id,
      node_id: issue.node_id,
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      state_reason: issue.state_reason,
      html_url: `https://github.com/${issue.repo}/issues/${issue.number}`,
      repository_url: `${API}/repos/${issue.repo}`,
      labels: issue.labels.map((name) => ({ name })),
      assignees: issue.assignees.map((login) => ({ login })),
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      ...(issue.pull_request ? { pull_request: { url: "x" } } : {}),
      ...(issue.author ? { user: { login: issue.author } } : {}),
      parent_issue_url: this.parentUrl(issue),
      sub_issues_summary: { total: this.childrenOf(issue).length, completed: 0 },
    };
  }

  childrenOf(issue: FakeIssue): FakeIssue[] {
    return [...this.issues.values()].filter((i) => i.parentId === issue.id);
  }

  private parentUrl(issue: FakeIssue): string | null {
    const parent = issue.parentId === undefined ? undefined : this.issues.get(issue.parentId);
    return parent ? `${API}/repos/${parent.repo}/issues/${parent.number}` : null;
  }

  /** #311: issues created through the API (POST /repos/:repo/issues). */
  createdIssues: FakeIssue[] = [];

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, url, authorization: headers.Authorization ?? null, body });
    const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
      new Response(status === 204 ? null : JSON.stringify(value), { status, headers: { "content-type": "application/json", ...extra } });
    if (!headers.Authorization?.startsWith("Bearer ")) return json({ message: "Bad credentials" }, 401);
    const parsed = new URL(url);
    const path = parsed.pathname;
    const moved = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const renamed = moved ? this.renames.get(decodeURIComponent(moved[1] ?? "")) : undefined;
    if (moved && renamed) {
      // GitHub answers 301 to reads and 307 to writes on a renamed repository.
      const location = `${this.redirectOrigin}/repos/${renamed}${moved[2] ?? ""}${parsed.search}`;
      return json({ message: "Moved Permanently", url: location }, method === "GET" ? 301 : 307, { location });
    }

    if (path === "/user") return this.viewerForbidden ? json({ message: "forbidden" }, 403) : json({ login: SERVICE_LOGIN });
    if (path === `/orgs/${OWNER}/repos`) return json([{ full_name: REPO, archived: false, has_issues: true }, { full_name: "acme/old", archived: true }]);
    const file = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(path);
    if (file && method === "GET") {
      const content = this.files.get(`${decodeURIComponent(file[1] ?? "")}/${decodeURIComponent(file[2] ?? "")}`);
      if (content === undefined) return json({ message: "Not Found" }, 404);
      return json({ encoding: "base64", content: Buffer.from(content).toString("base64") });
    }
    if (path === "/graphql" && method === "POST") return this.graphql(body as { query: string; variables: Record<string, unknown> }, json);

    const list = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(path);
    if (list && method === "GET") {
      const repo = decodeURIComponent(list[1] ?? "");
      const state = parsed.searchParams.get("state") ?? "open";
      const since = parsed.searchParams.get("since");
      const labels = (parsed.searchParams.get("labels") ?? "").split(",").filter(Boolean).map((l) => l.toLowerCase());
      const pool = [...this.issues.values()]
        .filter((i) => i.repo === repo)
        .filter((i) => state === "all" || i.state === state)
        .filter((i) => !since || i.updated_at >= since)
        .filter((i) => labels.every((l) => i.labels.map((x) => x.toLowerCase()).includes(l)))
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
      const page = Number(parsed.searchParams.get("page") ?? "1");
      const slice = pool.slice((page - 1) * this.pageSize, page * this.pageSize);
      const hasNext = page * this.pageSize < pool.length;
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return json(slice.map((i) => this.render(i)), 200, hasNext ? { link: `<${next.toString()}>; rel="next"` } : {});
    }

    if (list && method === "POST") {
      const repo = decodeURIComponent(list[1] ?? "");
      const number = Math.max(0, ...[...this.issues.values()].filter((i) => i.repo === repo).map((i) => i.number)) + 1;
      const issue = this.addIssue({ number, repo, title: String(body.title), body: body.body ?? null, labels: (body.labels as string[] | undefined) ?? [], author: SERVICE_LOGIN });
      this.createdIssues.push(issue);
      return json(this.render(issue), 201);
    }

    const subs = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/sub_issues$/.exec(path);
    if (subs) {
      const repo = decodeURIComponent(subs[1] ?? "");
      const parent = [...this.issues.values()].find((i) => i.repo === repo && i.number === Number(subs[2]));
      if (!parent) return json({ message: "Not Found" }, 404);
      if (method === "GET") return json(this.childrenOf(parent).map((i) => this.render(i)));
      if (method === "POST") {
        const child = this.issues.get(Number(body.sub_issue_id));
        if (!child) return json({ message: "Validation Failed" }, 422);
        if (child.parentId !== undefined) return json({ message: "Issue may only have one parent" }, 422);
        child.parentId = parent.id;
        return json(this.render(parent), 201);
      }
    }

    const one = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)(\/comments|\/labels(?:\/([^/]+))?)?$/.exec(path);
    if (one) {
      const repo = decodeURIComponent(one[1] ?? "");
      const issue = [...this.issues.values()].find((i) => i.repo === repo && i.number === Number(one[2]));
      if (!issue) return json({ message: "Not Found" }, 404);
      const sub = one[3];
      if (!sub && method === "GET") return json(this.render(issue));
      if (!sub && method === "PATCH") {
        Object.assign(issue, { state: body.state, state_reason: body.state_reason ?? null });
        issue.updated_at = this.tick();
        return json(this.render(issue));
      }
      if (sub === "/comments" && method === "GET") {
        return json(this.comments.filter((c) => c.issueId === issue.id).map((c) => ({
          id: c.id, body: c.body, user: { login: c.login }, html_url: `https://github.com/${issue.repo}/issues/${issue.number}#issuecomment-${c.id}`, created_at: c.created_at, updated_at: c.updated_at,
        })));
      }
      if (sub === "/comments" && method === "POST") {
        const comment = this.addComment(issue.number, SERVICE_LOGIN, String(body.body), issue.repo);
        return json({ id: comment.id }, 201);
      }
      if (sub === "/labels" && method === "POST") {
        for (const label of body.labels as string[]) if (!issue.labels.includes(label)) issue.labels.push(label);
        issue.updated_at = this.tick();
        return json(issue.labels.map((name) => ({ name })));
      }
      if (sub?.startsWith("/labels/") && method === "DELETE") {
        const name = decodeURIComponent(one[4] ?? "");
        if (!issue.labels.includes(name)) return json({ message: "Label does not exist" }, 404);
        issue.labels = issue.labels.filter((l) => l !== name);
        issue.updated_at = this.tick();
        return json([]);
      }
    }
    return json({ message: `unhandled ${method} ${path}` }, 404);
  };

  private graphql(body: { query: string; variables: Record<string, unknown> }, json: (value: unknown, status?: number) => Response): Response {
    const q = body.query;
    if (q.includes("nodes(ids:")) {
      const ids = body.variables.ids as string[];
      return json({
        data: {
          nodes: ids.map((id) => {
            const column = this.columns.get(id);
            return {
              id,
              projectItems: { nodes: column ? [{ id: `item-${id}`, project: { number: 7, owner: { login: OWNER } }, fieldValueByName: { name: column } }] : [] },
            };
          }),
        },
      });
    }
    if (q.includes("node(id:")) {
      const issue = [...this.issues.values()].find((i) => i.node_id === body.variables.id);
      return json({ data: { node: issue ? { number: issue.number, repository: { nameWithOwner: issue.repo } } : null } });
    }
    if (q.includes("items(first: 100")) {
      const nodes = [...this.columns.entries()].map(([id, column]) => ({
        id: `item-${id}`,
        fieldValueByName: { name: column },
        content: { id },
      }));
      return json({ data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
    }
    if (q.includes("projectV2(number:")) {
      return json({ data: { organization: { projectV2: { id: "proj-node", field: { id: "field-status", options: this.projectOptions } } } } });
    }
    if (q.includes("addProjectV2ItemById")) {
      const contentId = String(body.variables.content);
      this.projectAdds.push(contentId);
      return json({ data: { addProjectV2ItemById: { item: { id: `item-${contentId}` } } } });
    }
    if (q.startsWith("mutation")) {
      const itemId = String(body.variables.item);
      const optionId = String(body.variables.option);
      this.columnMoves.push({ itemId, optionId });
      const option = this.projectOptions.find((o) => o.id === optionId);
      if (option) this.columns.set(itemId.replace(/^item-/, ""), option.name);
      return json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: itemId } } } });
    }
    return json({ errors: [{ message: "unhandled query" }] });
  }
}
