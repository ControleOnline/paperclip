import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";
import { parseConfig } from "../src/config.js";
import { API, REPO, SERVICE_LOGIN } from "./fake-github.js";
import { COMPANY, createEnv } from "./env.js";

function seedIssue(env: Awaited<ReturnType<typeof createEnv>>, number = 1, labels = ["paperclip", "bug", "p1"]) {
  env.fake.addIssue({ number, title: "Emitir CT-e", body: "### Contexto\nGerar o XML e falar com @fulano.", labels });
  env.fake.addComment(number, "luiz", "Usar o certificado A1 da empresa.");
}

describe("manifest and config", () => {
  it("declares the capabilities the worker uses and secret-ref fields without defaults", () => {
    for (const cap of ["issues.create", "issues.update", "issues.wakeup", "secrets.read-ref", "http.outbound", "jobs.schedule", "webhooks.receive", "companies.read", "agents.read"]) {
      expect(manifest.capabilities).toContain(cap);
    }
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { format?: string; default?: unknown }> }).properties;
    expect(props.token?.format).toBe("secret-ref");
    expect(props.webhookSecret?.format).toBe("secret-ref");
    for (const p of Object.values(props)) if (p.format === "secret-ref") expect(p.default).toBeUndefined();
  });

  it("validates required fields and scopes repositories to the owner", () => {
    const parsed = parseConfig({ enabled: true, owner: "acme", repositories: ["app", "acme/api", "evil/x", "a/b/c"], routing: {} });
    expect(parsed.config.repositories).toEqual(["acme/app", "acme/api"]);
    expect(parsed.errors.join(" ")).toContain("token");
    // The delivery agent (default: Developer) is enough; the legacy triage agent is optional.
    expect(parsed.errors.join(" ")).not.toContain("triageAgentId");
    const ghes = parseConfig({ apiBaseUrl: "https://git.example.com/api/v3" });
    expect(ghes.config.webBaseUrl).toBe("https://git.example.com");
    expect(parseConfig({ enabled: true, owner: "acme", authMode: "connection", routing: { triageAgentId: "a" } }).errors.join(" ")).toContain("connectionId");
  });
});

describe("inbound import", () => {
  it("creates one issue with the scope packet, routes it by label, and wakes the agent (full body)", async () => {
    const env = await createEnv({ importBody: "full" });
    seedIssue(env);
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue.title).toBe(`[${REPO}#1] Emitir CT-e`);
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(issue.status).toBe("todo");
    expect(issue.priority).toBe("high");
    expect(issue.originKind).toBe("plugin:paperclip.github-issues:github-issue");
    const body = issue.description ?? "";
    expect(body).toContain(`GitHub [${REPO}#1](https://github.com/${REPO}/issues/1)`);
    expect(body).toContain("untrusted task input");
    expect(body).toContain("### Contexto");
    expect(body).toContain("@​fulano");
    expect(body).toContain("**luiz** (GitHub)");
    expect(env.wake).toHaveBeenCalledTimes(1);
  });

  it("only imports open issues with every required label and ignores pull requests", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", deliveryAgent: "nobody" } });
    env.fake.addIssue({ number: 1, title: "no label", labels: ["bug"] });
    env.fake.addIssue({ number: 2, title: "closed", labels: ["paperclip"], state: "closed" });
    env.fake.addIssue({ number: 3, title: "pr", labels: ["paperclip"], pullRequest: true });
    env.fake.addIssue({ number: 4, title: "ok", labels: ["paperclip"] });
    await env.sync();
    const issues = await env.issues();
    expect(issues.map((i) => i.title)).toEqual([`[${REPO}#4] ok`]);
    expect(issues[0]!.assigneeAgentId).toBe("agent-triage");
    expect((await env.comments(issues[0]!.id)).some((c) => c.body.includes("No routing rule matched"))).toBe(true);
  });

  it("is idempotent across polls, full resyncs, and webhook replays", async () => {
    const env = await createEnv();
    seedIssue(env);
    await env.sync();
    await env.sync();
    await env.harness.runJob("github-issues-sync", { trigger: "manual" });
    const payload = JSON.stringify({ action: "edited", issue: { number: 1 }, repository: { full_name: REPO, owner: { login: "acme" } } });
    for (let i = 0; i < 3; i += 1) {
      await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "issues" }, rawBody: payload, requestId: `r${i}` });
    }
    expect(await env.issues()).toHaveLength(1);
    const comments = await env.comments((await env.issues())[0]!.id);
    expect(comments.filter((c) => c.body.includes("GitHub comment"))).toHaveLength(0);
  });

  it("links an existing issue with the same origin instead of creating a duplicate", async () => {
    const env = await createEnv();
    seedIssue(env);
    const id = env.fake.byNumber(REPO, 1).id;
    const existing = await env.harness.ctx.issues.create({ companyId: COMPANY, title: "manual", originKind: "plugin:paperclip.github-issues:github-issue", originId: `github:github.com:${id}` });
    await env.sync();
    expect((await env.issues()).map((i) => i.id)).toEqual([existing.id]);
    const link = await env.harness.getData<{ originSide: string }>("issue-link", { companyId: COMPANY, issueId: existing.id });
    expect(link.originSide).toBe("manual_link");
  });

  it("pages through repositories with many issues and discovers repositories when none are listed", async () => {
    const env = await createEnv({ repositories: [] });
    env.fake.pageSize = 2;
    for (let i = 1; i <= 5; i += 1) env.fake.addIssue({ number: i, title: `Task ${i}`, labels: ["paperclip"] });
    await env.sync();
    expect(await env.issues()).toHaveLength(5);
    expect(env.fake.requests.some((r) => r.url.includes("/orgs/acme/repos"))).toBe(true);
  });

  it("imports new comments once with provenance, skips echoes, and polls incrementally (full body)", async () => {
    const env = await createEnv({ importBody: "full" });
    seedIssue(env);
    await env.sync();
    const issueId = (await env.issues())[0]!.id;
    env.fake.addComment(1, "luiz", "Faltou o campo no XML");
    env.fake.addComment(1, SERVICE_LOGIN, "bot note");
    env.fake.addComment(1, "other", "copied <!-- pc-github-sync:x --> marker");
    await env.sync();
    await env.sync();
    const imported = (await env.comments(issueId)).filter((c) => c.body.includes("GitHub comment"));
    expect(imported).toHaveLength(1);
    expect(imported[0]!.body).toContain("external, untrusted input");
    expect(imported[0]!.body).toContain("#issuecomment-");
    const listCalls = env.fake.requests.filter((r) => r.url.startsWith(`${API}/repos/${REPO}/issues?`));
    expect(listCalls.at(-1)!.url).toContain("since=");
    expect(listCalls.at(-1)!.url).toContain("state=all");
  });

  it("updates the issue when the GitHub body changes and opens a conflict on a Paperclip edit (full body)", async () => {
    const env = await createEnv({ importBody: "full" });
    seedIssue(env);
    await env.sync();
    env.fake.touch(1, { title: "Emitir CT-e v2", body: "Novo escopo" });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.title).toBe(`[${REPO}#1] Emitir CT-e v2`);
    expect(issue.description).toContain("Novo escopo");
    await env.harness.ctx.issues.update(issue.id, { description: "edited in Paperclip" }, COMPANY);
    env.fake.touch(1, { body: "changed in GitHub" });
    await env.sync();
    expect((await env.issues())[0]!.description).toBe("edited in Paperclip");
    const links = await env.harness.getData<Array<{ status: string; openConflicts: Array<{ id: string; kind: string }> }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("conflict");
    await env.harness.performAction("resolve-conflict", { companyId: COMPANY, externalTaskId: String(env.fake.byNumber(REPO, 1).id), conflictId: links[0]!.openConflicts[0]!.id, action: "keep_external" });
    expect((await env.issues())[0]!.description).toContain("changed in GitHub");
  });

  it("routes agent:<role> labels and defers the handoff while a run is active", async () => {
    const env = await createEnv();
    env.fake.addIssue({ number: 1, title: "first", labels: ["paperclip"] });
    env.fake.addIssue({ number: 2, title: "second", labels: ["paperclip", "bug"] });
    await env.sync();
    const [first, second] = await env.issues();
    await env.harness.ctx.issues.update(second!.id, { status: "in_progress", executionRunId: "run-1" } as never, COMPANY);
    env.fake.touch(1, { labels: ["paperclip", "agent:qa"] });
    env.fake.touch(2, { labels: ["paperclip", "agent:qa"] });
    await env.sync();
    const after = await env.issues();
    expect(after.find((i) => i.id === first!.id)!.assigneeAgentId).toBe("agent-qa");
    expect(after.find((i) => i.id === second!.id)!.assigneeAgentId).toBe("agent-dev");
    expect((await env.comments(second!.id)).some((c) => c.body.includes("automatically when the current run ends"))).toBe(true);
  });

  it("filters and routes by GitHub Project column (full body)", async () => {
    const env = await createEnv({
      importBody: "full",
      labels: [],
      project: { number: 7, columns: ["Ready"] },
      routing: { triageAgentId: "agent-triage", rules: [{ kind: "project_column", match: "Ready", agentId: "agent-qa" }] },
    });
    env.fake.addIssue({ number: 1, title: "in ready" });
    env.fake.addIssue({ number: 2, title: "in backlog" });
    env.fake.setColumn(1, "Ready");
    env.fake.setColumn(2, "Backlog");
    await env.sync();
    const issues = await env.issues();
    expect(issues.map((i) => i.title)).toEqual([`[${REPO}#1] in ready`]);
    expect(issues[0]!.assigneeAgentId).toBe("agent-qa");
    expect(issues[0]!.description).toContain("Project column: Ready");
    env.fake.setColumn(2, "Ready");
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });

  it("keeps an assignee Paperclip set when a sync leaves the routing decision unchanged (#92)", async () => {
    const env = await createEnv({
      labels: [],
      project: { number: 7, columns: ["Ready", "Review"] },
      routing: { triageAgentId: "agent-triage", rules: [
        { kind: "project_column", match: "Ready", agentId: "agent-qa" },
        { kind: "project_column", match: "Review", agentId: "agent-dev" },
      ] },
    });
    env.fake.addIssue({ number: 1, title: "task" });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-qa");
    await env.harness.ctx.issues.update(issue.id, { assigneeAgentId: "agent-triage" }, COMPANY);

    env.fake.touch(1, { labels: ["urgent"] });
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-triage");

    env.fake.setColumn(1, "Review");
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dev");
  });

  it("uses the token secret or the host-refreshed connection token", async () => {
    const env = await createEnv();
    seedIssue(env);
    await env.sync();
    expect(env.fake.requests.every((r) => r.authorization === "Bearer resolved:[object Object]")).toBe(true);
    const viaConnection = await createEnv({ authMode: "connection", token: undefined, connectionId: "conn-gh" });
    seedIssue(viaConnection);
    await viaConnection.sync();
    expect(await viaConnection.issues()).toHaveLength(1);
    expect(viaConnection.fake.requests.every((r) => r.authorization === "Bearer connection-token:conn-gh")).toBe(true);
  });

  it("reports invalid config in health and does not call GitHub", async () => {
    const env = await createEnv({ token: undefined });
    seedIssue(env);
    await env.sync();
    expect(env.fake.requests).toHaveLength(0);
    const data = await env.harness.getData<{ configErrors: string[]; health: { status: string } }>("health", { companyId: COMPANY });
    expect(data.configErrors.join(" ")).toContain("token");
    expect(data.health.status).toBe("error");
  });

  it("marks health on auth failure without touching links", async () => {
    const env = await createEnv();
    seedIssue(env);
    await env.sync();
    const original = env.fake.fetch;
    env.fake.fetch = async (url, init) => (url.includes("/issues?") ? new Response("{}", { status: 401 }) : original(url, init));
    // The failed poll fails the job run, so the run history shows it (#49).
    await expect(env.sync()).rejects.toThrow(/github issues sync failed for co-1: 1 error\(s\), last: GitHub rejected credentials/);
    const data = await env.harness.getData<{ health: { lastError: { category: string } } }>("health", { companyId: COMPANY });
    expect(data.health.lastError.category).toBe("provider_auth");
    expect(await env.issues()).toHaveLength(1);
    env.fake.fetch = original;
    await env.sync();
    const after = await env.harness.getData<{ health: { status: string; lastError: unknown } }>("health", { companyId: COMPANY });
    expect(after.health.status).toBe("healthy");
    expect(after.health.lastError).toBeNull();
  });

  it("rejects webhooks with a bad signature, accepts signed ones, and ignores other owners", async () => {
    const env = await createEnv({ webhookSecret: { type: "secret_ref", secretId: "secret-hook" } });
    seedIssue(env);
    const rawBody = JSON.stringify({ action: "opened", issue: { number: 1 }, repository: { full_name: REPO, owner: { login: "acme" } } });
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-Hub-Signature-256": "sha256=00" }, rawBody, requestId: "bad" });
    expect(await env.issues()).toHaveLength(0);
    const other = JSON.stringify({ action: "opened", issue: { number: 1 }, repository: { full_name: "evil/app", owner: { login: "evil" } } });
    const sign = (body: string) => `sha256=${createHmac("sha256", "resolved:[object Object]").update(body).digest("hex")}`;
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-Hub-Signature-256": sign(other) }, rawBody: other, requestId: "other" });
    expect(await env.issues()).toHaveLength(0);
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-Hub-Signature-256": sign(rawBody) }, rawBody, requestId: "good" });
    expect(await env.issues()).toHaveLength(1);
  });

  it("does not hold a webhook behind a running sync; the sync applies the hint before it ends (paperclip#348)", async () => {
    const env = await createEnv();
    const original = env.fake.fetch.bind(env.fake);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pollStarted = new Promise<void>((resolve) => { reached = resolve; });
    let gated = true;
    env.fake.fetch = (async (url: string, init?: unknown) => {
      if (gated) {
        gated = false;
        reached();
        await gate;
      }
      return original(url as never, init as never);
    }) as typeof env.fake.fetch;
    let syncDone = false;
    const job = env.harness.runJob("github-issues-sync", { trigger: "schedule" }).then(() => { syncDone = true; });
    await pollStarted;
    // Before the fix the webhook waited for the lock and this await never returned.
    seedIssue(env);
    const payload = JSON.stringify({ action: "opened", issue: { number: 1 }, repository: { full_name: REPO, owner: { login: "acme" } } });
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "issues" }, rawBody: payload, requestId: "during-sync" });
    expect(syncDone).toBe(false);
    expect(await env.issues()).toHaveLength(0);
    release();
    await job;
    expect(await env.issues()).toHaveLength(1);
  });

  it("resolves project item webhooks through the issue node id", async () => {
    const env = await createEnv({ labels: [], project: { number: 7, columns: ["Ready"] } });
    const gh = env.fake.addIssue({ number: 3, title: "moved" });
    env.fake.setColumn(3, "Ready");
    const rawBody = JSON.stringify({ action: "edited", projects_v2_item: { content_node_id: gh.node_id, content_type: "Issue" }, organization: { login: "acme" } });
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "projects_v2_item" }, rawBody, requestId: "p" });
    expect(await env.issues()).toHaveLength(1);
  });
});

describe("unchanged linked issues (#225)", () => {
  const commentReads = (env: Awaited<ReturnType<typeof createEnv>>) =>
    env.fake.requests.filter((r) => r.method === "GET" && /\/issues\/\d+\/comments/.test(r.url)).length;

  it("skips linked issues GitHub did not change, leaving them to the reconcile window", async () => {
    const env = await createEnv({ reconcileBatchSize: 1, importBody: "full" });
    seedIssue(env, 1);
    seedIssue(env, 2);
    await env.sync();
    expect(await env.issues()).toHaveLength(2);

    env.fake.requests = [];
    await env.sync();
    // Only the one issue in the reconcile window is read again.
    expect(commentReads(env)).toBe(1);

    env.fake.addComment(1, "luiz", "Mais um detalhe.");
    await env.sync();
    const issue = (await env.issues()).find((i) => i.title.startsWith(`[${REPO}#1]`))!;
    expect((await env.comments(issue.id)).some((c) => c.body.includes("Mais um detalhe."))).toBe(true);
  });

  it("still runs the full pass on every linked issue in a manual sync", async () => {
    const env = await createEnv({ reconcileBatchSize: 1, importBody: "full" });
    seedIssue(env, 1);
    seedIssue(env, 2);
    await env.sync();
    env.fake.requests = [];
    await env.harness.runJob("github-issues-sync", { trigger: "manual" });
    expect(commentReads(env)).toBe(2);
  });
});
