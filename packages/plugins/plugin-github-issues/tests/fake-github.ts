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
  /** paperclip#416: branch and changed files of a pull request. */
  head?: string;
  files?: Array<{ filename: string; status?: string; sha?: string; patch?: string }>;
  /** agents-brain-community#696: merge time of a pull request. */
  merged_at?: string;
  /** #311: login that opened the issue (absent = no user in the payload). */
  author?: string;
  /** #311: REST id of the parent, when the issue is a sub-issue. */
  parentId?: number;
}

export interface FakeComment {
  id: number;
  issueId: number;
  login: string;
  /** GitHub author_association; omitted from the payload when unset. */
  association?: string;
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
  /** CON-1778: last writer of the status value, by issue node id (absent = no creator). */
  statusSetters = new Map<string, { login: string; bot: boolean }>();
  /** paperclip#399: last project status change by issue node id. */
  statusHistory = new Map<string, { previous: string | null; status: string; actor: string }>();
  /** Sub-issue parent by child node id (#262). */
  parents = new Map<string, string>();
  projectAdds: string[] = [];
  pageSize = 100;
  viewerForbidden = false;
  /** #266: renamed repositories, old "owner/name" to new; old paths answer a redirect. */
  renames = new Map<string, string>();
  /** #266: where a renamed repository redirects to (another origin is refused by the client). */
  redirectOrigin = API;
  /** paperclip#285: repositories the connector can no longer read (lost access). */
  hiddenRepos = new Set<string>();
  /** paperclip#384: native blocked_by relations, dependent REST id -> blocker REST ids. */
  blockedBy = new Map<number, number[]>();
  /**
   * paperclip#435: every GraphQL call answers RATE_LIMITED (HTTP 200 with
   * errors), as GitHub does when the installation's GraphQL budget is spent.
   */
  graphqlRateLimited = false;
  /** paperclip#450: issue events (oldest first) by issue REST id. */
  events = new Map<number, Array<{ event: string; commit_id: string | null }>>();
  private seq = 1000;
  private bump = 0;

  constructor(private readonly now: () => number = () => Date.parse("2026-12-01T10:00:00.000Z")) {}

  private tick(): string {
    this.bump += 1;
    return new Date(this.now() + this.bump).toISOString();
  }

  addIssue(input: { number: number; title: string; body?: string | null; labels?: string[]; assignees?: string[]; repo?: string; state?: "open" | "closed"; pullRequest?: boolean; author?: string; createdAt?: string; mergedAt?: string; head?: string; files?: FakeIssue["files"] }): FakeIssue {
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
      ...(input.mergedAt ? { merged_at: input.mergedAt } : {}),
      ...(input.author ? { author: input.author } : {}),
      ...(input.head ? { head: input.head } : {}),
      ...(input.files ? { files: input.files } : {}),
    };
    this.issues.set(id, issue);
    return issue;
  }

  touch(number: number, patch: Partial<FakeIssue>, repo = REPO): void {
    const issue = this.byNumber(repo, number);
    Object.assign(issue, patch);
    issue.updated_at = this.tick();
  }

  /** paperclip#450: closes the issue as completed, as a merged `Closes #N` pull request (commit) or a person (null) does. */
  closeAsCompleted(number: number, commit: string | null, repo = REPO): void {
    const issue = this.byNumber(repo, number);
    this.events.set(issue.id, [...(this.events.get(issue.id) ?? []), { event: "closed", commit_id: commit }]);
    this.touch(number, { state: "closed", state_reason: "completed" }, repo);
  }

  /** paperclip#285: the issue is deleted on GitHub (reads answer 404). */
  remove(number: number, repo = REPO): void {
    this.issues.delete(this.byNumber(repo, number).id);
  }

  setColumn(number: number, column: string | null, repo = REPO): void {
    const issue = this.byNumber(repo, number);
    if (column === null) this.columns.delete(issue.node_id);
    else this.columns.set(issue.node_id, column);
  }

  addComment(number: number, login: string, body: string, repo = REPO, association?: string): FakeComment {
    const issue = this.byNumber(repo, number);
    const comment: FakeComment = { id: ++this.seq, issueId: issue.id, login, body, created_at: this.tick(), updated_at: this.tick() };
    if (association) comment.association = association;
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

  /** paperclip#435: GraphQL reads (queries, not mutations) the connector sent. */
  graphqlQueries(): FakeRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.url.endsWith("/graphql") && !/^\s*mutation\b/.test(String((r.body as { query?: string })?.query ?? "")));
  }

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
      ...(issue.pull_request ? { pull_request: { url: "x", merged_at: issue.merged_at ?? null } } : {}),
      ...(issue.author ? { user: { login: issue.author } } : {}),
      parent_issue_url: this.parentUrl(issue),
      sub_issues_summary: { total: this.childrenOf(issue).length, completed: this.childrenOf(issue).filter((c) => c.state === "closed").length },
      issue_dependencies_summary: { blocked_by: (this.blockedBy.get(issue.id) ?? []).length, total_blocked_by: (this.blockedBy.get(issue.id) ?? []).length, blocking: 0, total_blocking: 0 },
    };
  }

  childrenOf(issue: FakeIssue): FakeIssue[] {
    return [...this.issues.values()].filter((i) => i.parentId === issue.id);
  }

  private parentUrl(issue: FakeIssue): string | null {
    const parent = issue.parentId === undefined ? undefined : this.issues.get(issue.parentId);
    return parent ? `${API}/repos/${parent.repo}/issues/${parent.number}` : null;
  }

  /** #311: queries sent to /search/issues. */
  searches: string[] = [];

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
    if (path === "/graphql" && method === "POST") {
      if (this.graphqlRateLimited) {
        const reset = String(Math.floor(this.now() / 1000) + 600);
        return json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit already exceeded for installation ID 1." }] }, 200, { "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset });
      }
      return this.graphql(body as { query: string; variables: Record<string, unknown> }, json);
    }
    // paperclip#435: the REST Projects v2 API (project, fields, items).
    const projectRest = new RegExp(`^/orgs/${OWNER}/projectsV2/(\\d+)(/fields|/items)?$`).exec(path);
    if (projectRest && method === "GET") return this.projectRest(projectRest[2] ?? "", parsed, json);

    if (path === "/search/issues" && method === "GET") {
      // #311: enough of the search syntax for the webhook sibling lookup.
      const q = parsed.searchParams.get("q") ?? "";
      const phrase = /"([^"]*)"/.exec(q)?.[1]?.toLowerCase() ?? "";
      const repo = /repo:(\S+)/.exec(q)?.[1];
      const author = /author:(\S+)/.exec(q)?.[1]?.toLowerCase();
      this.searches.push(q);
      if (/\bis:pr\b/.test(q)) {
        // agents-brain-community#696: merged pull requests since a time.
        const updated = /updated:>=(\S+)/.exec(q)?.[1];
        if (updated) {
          // paperclip#416: every pull request updated since a time.
          const recent = [...this.issues.values()].filter((i) => i.pull_request && i.updated_at >= updated).map((i) => this.render(i));
          return json({ total_count: recent.length, items: recent });
        }
        const since = /merged:>=(\S+)/.exec(q)?.[1];
        const pulls = [...this.issues.values()]
          .filter((i) => i.pull_request && i.merged_at && (!since || i.merged_at >= since))
          .map((i) => this.render(i));
        return json({ total_count: pulls.length, items: pulls });
      }
      const items = [...this.issues.values()]
        .filter((i) => !i.pull_request && i.state === "open")
        .filter((i) => !repo || i.repo === repo)
        .filter((i) => !author || i.author?.toLowerCase() === author)
        .filter((i) => !phrase || i.title.toLowerCase().includes(phrase))
        .map((i) => this.render(i));
      return json({ total_count: items.length, items });
    }

    const repoOnly = /^\/repos\/([^/]+\/[^/]+)$/.exec(path);
    if (repoOnly && method === "GET") {
      const repo = decodeURIComponent(repoOnly[1] ?? "");
      if (this.hiddenRepos.has(repo)) return json({ message: "Not Found" }, 404);
      return json({ id: 1, full_name: repo });
    }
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

    const deps = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(path);
    if (deps) {
      const repo = decodeURIComponent(deps[1] ?? "");
      const dependent = [...this.issues.values()].find((i) => i.repo === repo && i.number === Number(deps[2]));
      if (!dependent) return json({ message: "Not Found" }, 404);
      const current = this.blockedBy.get(dependent.id) ?? [];
      if (method === "GET") return json(current.map((id) => this.issues.get(id)).filter((i): i is FakeIssue => Boolean(i)).map((i) => this.render(i)));
      if (method === "POST") {
        const blockerId = Number(body.issue_id);
        if (!this.issues.has(blockerId)) return json({ message: "Validation Failed" }, 422);
        if (current.includes(blockerId)) return json({ message: "Dependency already exists" }, 422);
        this.blockedBy.set(dependent.id, [...current, blockerId]);
        return json(this.render(dependent), 201);
      }
    }

    const pull = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)(\/files)?$/.exec(path);
    if (pull && method === "GET") {
      const issue = [...this.issues.values()].find((i) => i.repo === decodeURIComponent(pull[1] ?? "") && i.number === Number(pull[2]) && i.pull_request);
      if (!issue) return json({ message: "Not Found" }, 404);
      if (pull[3]) return json(issue.files ?? []);
      return json({ title: issue.title, body: issue.body, state: issue.state, merged_at: issue.merged_at ?? null, head: { ref: issue.head ?? "feature" } });
    }

    const events = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/events$/.exec(path);
    if (events && method === "GET") {
      const issue = [...this.issues.values()].find((i) => i.repo === decodeURIComponent(events[1] ?? "") && i.number === Number(events[2]));
      if (!issue) return json({ message: "Not Found" }, 404);
      return json(this.events.get(issue.id) ?? []);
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
          id: c.id, body: c.body, user: { login: c.login }, ...(c.association ? { author_association: c.association } : {}), html_url: `https://github.com/${issue.repo}/issues/${issue.number}#issuecomment-${c.id}`, created_at: c.created_at, updated_at: c.updated_at,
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

  setParent(child: number, parent: number, repo = REPO, parentRepo = repo): void {
    this.parents.set(this.byNumber(repo, child).node_id, this.byNumber(parentRepo, parent).node_id);
  }

  /** paperclip#385: a native sub-issue seen by both GraphQL (parents) and REST (parent_issue_url, sub_issues_summary). */
  linkSubIssue(child: number, parent: number, repo = REPO, parentRepo = repo): void {
    this.setParent(child, parent, repo, parentRepo);
    this.byNumber(repo, child).parentId = this.byNumber(parentRepo, parent).id;
  }

  /** GraphQL author: the connector account and "[bot]"/"app/" logins are Bot accounts. */
  private graphAuthor(issue: FakeIssue): { __typename: string; login: string } | null {
    if (!issue.author) return null;
    const bot = issue.author === SERVICE_LOGIN || issue.author.endsWith("[bot]") || issue.author.startsWith("app/");
    return { __typename: bot ? "Bot" : "User", login: issue.author.replace(/^app\//, "") };
  }

  private graphParent(issue: FakeIssue): { id: string; number: number; state: string; repository: { nameWithOwner: string } } | null {
    const parentNode = this.parents.get(issue.node_id);
    const parent = parentNode ? this.byNode(parentNode) : undefined;
    return parent ? { id: parent.node_id, number: parent.number, state: parent.state.toUpperCase(), repository: { nameWithOwner: parent.repo } } : null;
  }

  private byNode(nodeId: unknown): FakeIssue | undefined {
    return [...this.issues.values()].find((i) => i.node_id === nodeId);
  }

  /** Items of the project whose column is in a status filter like `status:"A","B"`. */
  private itemsIn(query: string, openOnly: boolean): FakeIssue[] {
    const match = /status:((?:"[^"]*",?)+)/.exec(query);
    const wanted = new Set((match?.[1] ?? "").split(",").map((c) => c.replace(/"/g, "").toLowerCase()).filter(Boolean));
    return [...this.issues.values()].filter((i) => {
      const column = this.columns.get(i.node_id);
      return column !== undefined && wanted.has(column.toLowerCase()) && (!openOnly || i.state === "open");
    });
  }

  /** paperclip#435: REST render of a board card, as GET .../projectsV2/N/items answers it. */
  private restItem(nodeId: string, column: string) {
    const issue = this.byNode(nodeId);
    const parentNode = issue ? this.parents.get(issue.node_id) : undefined;
    // Same parent the GraphQL fake reported (setParent / linkSubIssue), so the board reads did not change.
    const parent = parentNode ? this.byNode(parentNode) : undefined;
    const author = issue ? this.graphAuthor(issue) : null;
    return {
      id: 900000 + (issue?.id ?? 0),
      node_id: `item-${nodeId}`,
      content_type: "Issue",
      content: issue
        ? { ...this.render(issue), user: author ? { login: author.login, type: author.__typename === "Bot" ? "Bot" : "User" } : null }
        : { node_id: nodeId },
      fields: [
        { id: 101, name: "Status", data_type: "single_select", value: { id: this.projectOptions.find((o) => o.name === column)?.id ?? "opt-x", name: { raw: column, html: column } } },
        { id: 102, name: "Parent issue", data_type: "parent_issue", value: parent ? { node_id: parent.node_id, number: parent.number, state: parent.state, repository_url: `${API}/repos/${parent.repo}` } : null },
      ],
    };
  }

  /** Project reads of the REST Projects v2 API; items page with `after` like GitHub. */
  private projectRest(sub: string, parsed: URL, json: (value: unknown, status?: number, extra?: Record<string, string>) => Response): Response {
    if (sub === "") return json({ id: 7, node_id: "proj-node", number: 7 });
    if (sub === "/fields") {
      return json([
        { id: 100, node_id: "field-title", name: "Title", data_type: "title" },
        { id: 101, node_id: "field-status", name: "Status", data_type: "single_select", options: this.projectOptions.map((o) => ({ id: o.id, name: { raw: o.name, html: o.name } })) },
        { id: 102, node_id: "field-parent", name: "Parent issue", data_type: "parent_issue" },
      ]);
    }
    const all = [...this.columns.entries()];
    const size = Math.min(Number(parsed.searchParams.get("per_page") ?? "100"), this.pageSize);
    const offset = Number(parsed.searchParams.get("after") ?? "0");
    const slice = all.slice(offset, offset + size).map(([id, column]) => this.restItem(id, column));
    const next = new URL(parsed.toString());
    next.searchParams.set("after", String(offset + size));
    return json(slice, 200, offset + size < all.length ? { link: `<${next.toString()}>; rel="next"` } : {});
  }

  private graphql(body: { query: string; variables: Record<string, unknown> }, json: (value: unknown, status?: number) => Response): Response {
    const q = body.query;
    if (q.includes("query statusHistory")) {
      const event = this.statusHistory.get(String(body.variables.id));
      const nodes = event ? [{ project: { number: 7 }, previousStatus: event.previous, status: event.status, actor: { login: event.actor } }] : [];
      return json({ data: { node: { timelineItems: { nodes } } } });
    }
    if (q.includes("query statusSetter")) {
      const id = String(body.variables.id);
      const column = this.columns.get(id);
      const setter = this.statusSetters.get(id) ?? null;
      const creator = setter ? { __typename: setter.bot ? "Bot" : "User", login: setter.login } : null;
      return json({ data: { node: { projectItems: { nodes: column ? [{ project: { number: 7, owner: { login: OWNER } }, fieldValueByName: { name: column, creator } }] : [] } } } });
    }
    if (q.includes("items(first: 1, query:")) {
      return json({ data: { organization: { projectV2: { items: { totalCount: this.itemsIn(String(body.variables.query), false).length } } } } });
    }
    if (q.includes("items(first: 100")) {
      const nodes = this.itemsIn(String(body.variables.query), true).map((i) => ({
        id: `item-${i.node_id}`,
        fieldValueByName: { name: this.columns.get(i.node_id) },
        content: { __typename: "Issue", id: i.node_id, number: i.number, state: i.state.toUpperCase(), title: i.title, createdAt: i.created_at, repository: { nameWithOwner: i.repo }, labels: { nodes: i.labels.map((name) => ({ name })) }, author: this.graphAuthor(i), parent: this.graphParent(i) },
      }));
      return json({ data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
    }
    if (q.includes("parent { id }")) {
      const issue = this.byNode(body.variables.id);
      const parent = issue ? this.parents.get(issue.node_id) : undefined;
      return json({ data: { node: issue ? { id: issue.node_id, parent: parent ? { id: parent } : null } : null } });
    }
    if (q.includes("subIssues(")) {
      const issue = this.byNode(body.variables.id);
      if (!issue) return json({ data: { node: null } });
      const children = [...this.parents].filter(([, parent]) => parent === issue.node_id).map(([child]) => ({ id: child }));
      return json({ data: { node: { id: issue.node_id, number: issue.number, state: issue.state.toUpperCase(), repository: { nameWithOwner: issue.repo }, subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: children } } } });
    }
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
