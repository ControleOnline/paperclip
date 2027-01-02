import { describe, expect, it, vi } from "vitest";
import { WEBHOOK_PROMOTION_INTERVAL_MS, WebhookPromotionGate } from "../src/backlog-promotion.js";
import { GitHubClient, GitHubError } from "../src/github-client.js";
import { GRAPHQL_RESERVE_POINTS, RateBudget } from "../src/rate-budget.js";
import { createEnv } from "./env.js";
import { API, FakeGitHub, OWNER } from "./fake-github.js";

// paperclip#435 (CON-1941): the GraphQL budget of the App installation ran out
// before the hourly reset. 4 of 5 syncs ended with errors=1: the board read was
// refused, so the poll stopped before admission, hand-off and Working refill.
// The board is read over REST now, GraphQL backs off on a refusal and keeps a
// reserve for column moves, and the usage is measured per operation.

const COLUMNS = ["Ready", "Working", "In Review", "Deploy", "Backlog", "Blocked", "Done"];
const PROJECT = { owner: OWNER, ownerType: "organization" as const, number: 7, statusField: "Status" };

async function boardEnv() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: {
      triageAgentId: "agent-triage",
      rules: [{ kind: "repository", match: `${OWNER}/app`, agentId: "agent-dev" }],
    },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  const info = vi.spyOn(env.harness.ctx.logger, "info");
  const finished = () => info.mock.calls.filter((c) => c[0] === "github issues sync finished").map((c) => c[1] as Record<string, unknown>);
  return { env, finished };
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("board read over REST (paperclip#435 rule 1)", () => {
  it("a project sync reads the board through the REST Projects API and sends no GraphQL query", async () => {
    const { env, finished } = await boardEnv();
    env.fake.addIssue({ number: 1, title: "Ready card", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect((await env.issues())[0]?.assigneeAgentId).toBe("agent-dev");
    expect(env.fake.requests.some((r) => r.method === "GET" && r.url.startsWith(`${API}/orgs/${OWNER}/projectsV2/7/items?`))).toBe(true);
    expect(env.fake.graphqlQueries()).toHaveLength(0);
    expect(finished().at(-1)?.errors).toBe(0);
  });

  it("follows the Link header through every page of the board (no page cap)", async () => {
    const fake = new FakeGitHub();
    fake.pageSize = 2;
    fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
    for (let n = 1; n <= 5; n += 1) {
      fake.addIssue({ number: n, title: `Card ${n}`, labels: [`l${n}`] });
      fake.setColumn(n, n === 5 ? "Working" : "Ready");
    }
    const client = new GitHubClient(API, "t0ken", (u, i) => fake.fetch(u, i), async () => {});
    const states = await client.projectBoardStates(PROJECT);
    expect(states.size).toBe(5);
    expect(states.get(fake.byNumber("acme/app", 5).node_id)?.column).toBe("Working");
    const items = await client.projectBoardItems(PROJECT);
    expect(items.find((i) => i.number === 3)?.labels).toEqual(["l3"]);
    // Read once per client: the second lookup reuses the snapshot.
    await client.projectStates([fake.byNumber("acme/app", 1).node_id], PROJECT);
    expect(fake.requests.filter((r) => r.url.includes("/projectsV2/7/items"))).toHaveLength(3);
    expect(fake.graphqlQueries()).toHaveLength(0);
  });

  it("reads the project meta over REST and the snapshot follows the plugin's own column move", async () => {
    const fake = new FakeGitHub();
    fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
    const issue = fake.addIssue({ number: 1, title: "Card" });
    fake.setColumn(1, "Ready");
    const client = new GitHubClient(API, "t0ken", (u, i) => fake.fetch(u, i), async () => {});
    const meta = await client.projectMeta(PROJECT);
    expect(meta).toMatchObject({ projectId: "proj-node", fieldId: "field-status" });
    // A sync pass reads the whole board first; later lookups come from it.
    const before = await client.projectBoardStates(PROJECT);
    await client.setProjectColumn(meta, before.get(issue.node_id)!.itemId, "opt-Working");
    expect((await client.projectStates([issue.node_id], PROJECT)).get(issue.node_id)?.column).toBe("Working");
    expect(fake.graphqlQueries()).toHaveLength(0);
  });
});

describe("a refusal backs off instead of failing the sync (paperclip#435 rule 2)", () => {
  it("a spent GraphQL budget does not stop the poll: admission runs and the sync ends with errors=0", async () => {
    const { env, finished } = await boardEnv();
    env.fake.graphqlRateLimited = true;
    env.fake.addIssue({ number: 1, title: "Ready card", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect((await env.issues())[0]?.assigneeAgentId).toBe("agent-dev");
    expect(finished().at(-1)?.errors).toBe(0);
  });

  it("a secondary limit (403 with points left) is a rate limit, not rejected credentials, and is not knocked on again until GitHub's time", async () => {
    let clock = Date.parse("2027-01-02T11:00:00.000Z");
    const budget = new RateBudget(() => clock);
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      return calls === 1
        ? response({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, 403, { "x-ratelimit-remaining": "4000", "retry-after": "120" })
        : response({ number: 1, id: 1 });
    };
    const client = new GitHubClient(API, "t0ken", fetch, async () => {}, budget);
    const first = await client.getIssue("acme/app", 1).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(GitHubError);
    expect((first as GitHubError).category).toBe("provider_rate_limited");
    expect((first as GitHubError).retryAfterSeconds).toBe(120);
    const second = await client.getIssue("acme/app", 1).catch((e: unknown) => e);
    expect((second as GitHubError).category).toBe("provider_rate_limited");
    expect(calls).toBe(1);
    clock += 121_000;
    expect(await client.getIssue("acme/app", 1)).toMatchObject({ number: 1 });
    expect(calls).toBe(2);
  });

  it("GraphQL RATE_LIMITED backs GraphQL off until the reset while REST keeps working", async () => {
    const fake = new FakeGitHub();
    fake.addIssue({ number: 1, title: "Card" });
    fake.graphqlRateLimited = true;
    const budget = new RateBudget(() => Date.parse("2026-12-01T10:00:00.000Z"));
    const client = new GitHubClient(API, "t0ken", (u, i) => fake.fetch(u, i), async () => {}, budget);
    const refused = await client.graphql("query statusSetter($id: ID!) { node(id: $id) { id } }", { id: "x" }).catch((e: unknown) => e);
    expect((refused as GitHubError).category).toBe("provider_rate_limited");
    expect((refused as GitHubError).retryAfterSeconds).toBe(600);
    expect(client.graphqlReadAllowed()).toBe(false);
    const sent = fake.requests.length;
    const move = await client.graphql("mutation { x }", {}).catch((e: unknown) => e);
    expect((move as GitHubError).category).toBe("provider_rate_limited");
    expect(fake.requests.length).toBe(sent);
    expect(await client.getIssue("acme/app", 1)).toMatchObject({ number: 1 });
  });

  it("below the reserve an optional GraphQL read is skipped and a column move still goes", async () => {
    const at = Date.parse("2027-01-02T11:00:00.000Z");
    const budget = new RateBudget(() => at);
    const queries: string[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      const query = String(JSON.parse(String(init?.body)).query);
      queries.push(query);
      return query.startsWith("mutation")
        ? response({ data: { ok: true } })
        : response({ data: { node: null, rateLimit: { cost: 1, remaining: GRAPHQL_RESERVE_POINTS - 1, resetAt: new Date(at + 1_800_000).toISOString(), limit: 5000 } } });
    };
    const client = new GitHubClient(API, "t0ken", fetch, async () => {}, budget);
    await client.graphql("query statusHistory($id: ID!) { node(id: $id) { id } }", { id: "x" });
    expect(client.graphqlReadAllowed()).toBe(false);
    const skipped = await client.graphql("query statusHistory($id: ID!) { node(id: $id) { id } }", { id: "y" }).catch((e: unknown) => e);
    expect((skipped as GitHubError).category).toBe("provider_rate_limited");
    expect((skipped as GitHubError).retryAfterSeconds).toBe(1800);
    expect(queries).toHaveLength(1);
    await client.graphql("mutation($item: ID!) { updateProjectV2ItemFieldValue(input: {}) { projectV2Item { id } } }", { item: "i" });
    expect(queries).toHaveLength(2);
  });
});

describe("usage is measured per resource and operation (paperclip#435 rule 3)", () => {
  it("counts REST calls and the real GraphQL cost, then starts a new window", async () => {
    const at = Date.parse("2027-01-02T11:00:00.000Z");
    const budget = new RateBudget(() => at);
    const fetch = async (url: string) => url.endsWith("/graphql")
      ? response({ data: { node: null, rateLimit: { cost: 7, remaining: 4000, resetAt: new Date(at + 600_000).toISOString(), limit: 5000 } } }, 200, { "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "4007" })
      : response({ number: 1, id: 1 }, 200, { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "8000", "x-ratelimit-limit": "8600", "x-ratelimit-reset": String(Math.floor(at / 1000) + 600) });
    const client = new GitHubClient(API, "t0ken", fetch, async () => {}, budget);
    await client.getIssue("acme/app", 1);
    await client.getIssue("acme/app", 2);
    await client.graphql("query statusSetter($id: ID!) { node(id: $id) { id } }", { id: "x" });
    const report = budget.report();
    expect(report.byResource.core).toEqual({ requests: 2, cost: 2, refused: 0 });
    expect(report.byResource.graphql).toEqual({ requests: 1, cost: 7, refused: 0 });
    expect(report.byOperation["GET /repos/:repo/issues/:n"]).toEqual({ requests: 2, cost: 2, refused: 0 });
    expect(report.byOperation["graphql query statusSetter"]).toEqual({ requests: 1, cost: 7, refused: 0 });
    expect(report.resources.core).toMatchObject({ limit: 8600, remaining: 8000 });
    expect(report.resources.graphql).toMatchObject({ remaining: 4000 });
    expect(budget.report().byResource).toEqual({});
  });

  it("the sync log and the health carry the usage since the last sync", async () => {
    const { env, finished } = await boardEnv();
    env.fake.addIssue({ number: 1, title: "Ready card", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const usage = finished().at(-1)?.githubUsage as { byResource: Record<string, { requests: number }>; byOperation: Record<string, unknown> };
    expect(usage.byResource.core?.requests).toBeGreaterThan(0);
    expect(Object.keys(usage.byOperation)).toContain("GET /projects/:owner/:n/items");
  });
});

// QA on PR #441: the client (and its board snapshot) lives for one webhook, so
// a per-client snapshot made every webhook page the whole board over REST
// (~25 core requests on 2,400 cards, 50-95 webhooks/h). A webhook now looks up
// only its card, and promotion runs only when an event can free a column.
describe("a webhook never pages the board (paperclip#435, QA on PR #441)", () => {
  const boardPages = (env: { fake: FakeGitHub }) => env.fake.requests.filter((r) => r.method === "GET" && r.url.includes("/projectsV2/7/items"));

  async function promotionEnv() {
    const env = await createEnv({
      syncMode: "bidirectional",
      labels: [],
      repositories: [],
      runMode: "symphony_compatible",
      openStatuses: ["Ready", "Working"],
      project: { number: 7, columns: COLUMNS },
      routing: { triageAgentId: "agent-triage", rules: [{ kind: "repository", match: `${OWNER}/app`, agentId: "agent-dev" }] },
      backlogPromotion: { enabled: true },
    });
    env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
    return env;
  }

  function webhook(env: Awaited<ReturnType<typeof promotionEnv>>, event: string, body: unknown, id: string) {
    return env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": event }, rawBody: JSON.stringify(body), requestId: id });
  }

  it("a webhook for a card on the board reads its column with one GraphQL nodes query and no board page", async () => {
    const env = await promotionEnv();
    const gh = env.fake.addIssue({ number: 1, title: "Ready card", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect((await env.issues())[0]?.assigneeAgentId).toBe("agent-dev");
    env.fake.requests.length = 0;
    await webhook(env, "issue_comment", { action: "created", issue: gh, comment: { id: 1, body: "hi" }, repository: { name: "app", full_name: `${OWNER}/app`, owner: { login: OWNER } }, organization: { login: OWNER } }, "w1");
    expect(env.fake.graphqlQueries().filter((r) => String((r.body as { query?: string }).query).includes("nodes(ids:"))).toHaveLength(1);
    expect(boardPages(env)).toHaveLength(0);
  });

  it("with GraphQL refused the card lookup falls back to the REST board instead of failing", async () => {
    const env = await promotionEnv();
    const gh = env.fake.addIssue({ number: 1, title: "Ready card", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    env.fake.graphqlRateLimited = true;
    env.fake.requests.length = 0;
    await webhook(env, "issue_comment", { action: "created", issue: gh, comment: { id: 1, body: "hi" }, repository: { name: "app", full_name: `${OWNER}/app`, owner: { login: OWNER } }, organization: { login: OWNER } }, "w1");
    expect(env.fake.graphqlQueries().length).toBeGreaterThan(0);
    expect(boardPages(env).length).toBeGreaterThan(0);
    expect((await env.issues())[0]?.assigneeAgentId).toBe("agent-dev");
  });

  it("promotion runs for a card move at most once per interval and never for a comment", async () => {
    const env = await promotionEnv();
    const gh = env.fake.addIssue({ number: 1, title: "Backlog card" });
    env.fake.setColumn(1, "Backlog");
    await env.sync();
    // The sync itself promotes the idle board's package; put it back.
    expect(env.fake.columns.get(gh.node_id)).toBe("Ready");
    env.fake.setColumn(1, "Backlog");
    const issue = { action: "created", issue: gh, comment: { id: 1, body: "hi" }, repository: { name: "app", full_name: `${OWNER}/app`, owner: { login: OWNER } }, organization: { login: OWNER } };
    const moved = { action: "edited", projects_v2_item: { content_node_id: gh.node_id, content_type: "Issue" }, organization: { login: OWNER } };
    env.fake.requests.length = 0;
    await webhook(env, "issue_comment", issue, "w1");
    expect(boardPages(env)).toHaveLength(0);
    expect(env.fake.columns.get(gh.node_id)).toBe("Backlog");
    await webhook(env, "projects_v2_item", moved, "w2");
    expect(boardPages(env).length).toBeGreaterThan(0);
    expect(env.fake.columns.get(gh.node_id)).toBe("Ready");
    env.fake.setColumn(1, "Backlog");
    env.fake.requests.length = 0;
    await webhook(env, "projects_v2_item", moved, "w3");
    expect(boardPages(env)).toHaveLength(0);
    expect(env.fake.columns.get(gh.node_id)).toBe("Backlog");
  });

  it("the gate lets one promoting event through per interval and company", () => {
    let at = 0;
    const gate = new WebhookPromotionGate(() => at);
    expect(gate.allow("co", "issue_comment")).toBe(false);
    expect(gate.allow("co", null)).toBe(false);
    expect(gate.allow("co", "projects_v2_item")).toBe(true);
    expect(gate.allow("co", "issues")).toBe(false);
    expect(gate.allow("other", "issues")).toBe(true);
    at += WEBHOOK_PROMOTION_INTERVAL_MS;
    expect(gate.allow("co", "issues")).toBe(true);
  });
});
