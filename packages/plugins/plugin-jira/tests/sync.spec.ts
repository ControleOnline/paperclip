import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";
import { CLOUD_ID, SERVICE_ACCOUNT, SITE, STATUSES, doc, para } from "./fake-jira.js";
import { COMPANY, createEnv } from "./env.js";

const human = { accountId: "acc-luiz", displayName: "Luiz" };

function seedTask(env: Awaited<ReturnType<typeof createEnv>>, id = "10001", key = "TMS-1") {
  env.fake.addIssue({
    id,
    key,
    summary: "Emitir CT-e pelo Frethical",
    description: doc(
      { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Contexto" }] },
      para("Gerar o XML e transmitir."),
    ),
    labels: ["Backend"],
    attachments: [{ id: "att-1", filename: "layout.pdf", mimeType: "application/pdf" }],
    extra: { customfield_10050: doc(para("Retorna protocolo de autorização")) },
  });
  env.fake.addComment(id, human, doc(para("Usar o certificado A1 da empresa.")));
}

describe("manifest", () => {
  it("declares the capabilities the worker uses and secret-ref fields", () => {
    for (const cap of ["issues.create", "issues.update", "issues.wakeup", "secrets.read-ref", "http.outbound", "jobs.schedule", "webhooks.receive", "companies.read", "agents.read"]) {
      expect(manifest.capabilities).toContain(cap);
    }
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { format?: string; default?: unknown }> }).properties;
    expect(props.oauthAccessToken?.format).toBe("secret-ref");
    expect(props.apiToken?.format).toBe("secret-ref");
    for (const p of Object.values(props)) if (p.format === "secret-ref") expect(p.default).toBeUndefined();
  });
});

describe("inbound import (full body)", () => {
  it("creates one issue with the full scope packet and routes it", async () => {
    const env = await createEnv({ importBody: "full" });
    seedTask(env);
    await env.sync();

    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue.title).toBe("[TMS-1] Emitir CT-e pelo Frethical");
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(issue.status).toBe("todo");
    expect(issue.priority).toBe("high");
    expect(issue.projectId).toBe("proj-1");
    expect(issue.originKind).toBe("plugin:paperclip.jira:jira-task");
    const body = issue.description ?? "";
    expect(body).toContain(`Jira [TMS-1](${SITE}/browse/TMS-1)`);
    expect(body).toContain("untrusted task input");
    expect(body).toContain("### Contexto");
    expect(body).toContain("## Acceptance criteria\n\nRetorna protocolo de autorização");
    expect(body).toContain(`[layout.pdf](${SITE}/rest/api/3/attachment/content/att-1)`);
    expect(body).toContain("**Luiz** (Jira)");
    expect(body).toContain("> Usar o certificado A1 da empresa.");
    expect(env.wake).toHaveBeenCalledTimes(1);
  });

  it("is idempotent across polls, full resyncs, and webhook replays", async () => {
    const env = await createEnv();
    seedTask(env);
    await env.sync();
    await env.sync();
    await env.harness.runJob("jira-sync", { trigger: "manual" });
    const payload = JSON.stringify({ webhookEvent: "jira:issue_updated", issue: { id: "10001", self: `${SITE}/rest/api/3/issue/10001` } });
    for (let i = 0; i < 3; i += 1) {
      await env.plugin.definition.onWebhook!({ endpointKey: "jira", headers: {}, rawBody: payload, requestId: `r${i}` });
    }
    expect(await env.issues()).toHaveLength(1);
    const comments = await env.comments((await env.issues())[0]!.id);
    expect(comments.filter((c) => c.body.includes("Jira comment"))).toHaveLength(0);
  });

  it("links an existing issue with the same origin instead of creating a duplicate", async () => {
    const env = await createEnv();
    seedTask(env);
    const existing = await env.harness.ctx.issues.create({ companyId: COMPANY, title: "manual", originKind: "plugin:paperclip.jira:jira-task", originId: "jira:example.atlassian.net:10001" });
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    expect(issues[0]!.id).toBe(existing.id);
    const link = await env.harness.getData<{ originSide: string }>("issue-link", { companyId: COMPANY, issueId: existing.id });
    expect(link.originSide).toBe("manual_link");
  });

  it("pages through large JQL results", async () => {
    const env = await createEnv();
    env.fake.pageSize = 2;
    for (let i = 1; i <= 5; i += 1) env.fake.addIssue({ id: String(20000 + i), key: `TMS-${i}`, summary: `Task ${i}` });
    await env.sync();
    expect(await env.issues()).toHaveLength(5);
  });

  it("imports new Jira comments once, with provenance, and skips echoes", async () => {
    const env = await createEnv({ importBody: "full" });
    seedTask(env);
    await env.sync();
    const issueId = (await env.issues())[0]!.id;
    env.fake.addComment("10001", human, doc(para("Faltou o campo @fulano no XML")));
    env.fake.addComment("10001", { accountId: SERVICE_ACCOUNT, displayName: "Paperclip Bot" }, doc(para("bot note")));
    await env.sync();
    await env.sync();
    const imported = (await env.comments(issueId)).filter((c) => c.body.includes("Jira comment"));
    expect(imported).toHaveLength(1);
    expect(imported[0]!.body).toContain("external, untrusted input");
    expect(imported[0]!.body).toContain("@​fulano");
    expect(imported[0]!.body).toContain("focusedCommentId=");
  });

  it("updates the issue when the Jira description changes", async () => {
    const env = await createEnv({ importBody: "full" });
    seedTask(env);
    await env.sync();
    env.fake.touch("10001", { summary: "Emitir CT-e v2", description: doc(para("Novo escopo")) });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.title).toBe("[TMS-1] Emitir CT-e v2");
    expect(issue.description).toContain("Novo escopo");
  });

  it("opens a field conflict instead of overwriting a Paperclip edit", async () => {
    const env = await createEnv({ importBody: "full" });
    seedTask(env);
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.harness.ctx.issues.update(issue.id, { description: "edited in Paperclip" }, COMPANY);
    env.fake.touch("10001", { description: doc(para("changed in Jira")) });
    await env.sync();
    expect((await env.issues())[0]!.description).toBe("edited in Paperclip");
    const links = await env.harness.getData<Array<{ status: string; openConflicts: Array<{ id: string; kind: string }> }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("conflict");
    expect(links[0]!.openConflicts[0]!.kind).toBe("field");
    await env.harness.performAction("resolve-conflict", { companyId: COMPANY, externalTaskId: "10001", conflictId: links[0]!.openConflicts[0]!.id, action: "keep_external" });
    expect((await env.issues())[0]!.description).toContain("changed in Jira");
  });

  it("re-routes on a new routing label, but only asks for a handoff while in progress", async () => {
    const env = await createEnv();
    seedTask(env);
    env.fake.addIssue({ id: "10002", key: "TMS-2", summary: "Second" });
    await env.sync();
    const [first, second] = await env.issues();
    await env.harness.ctx.issues.update(second!.id, { status: "in_progress" }, COMPANY);
    env.fake.touch("10001", { labels: ["pc:agent/qa"] });
    env.fake.touch("10002", { labels: ["pc:agent/qa"] });
    await env.sync();
    const after = await env.issues();
    expect(after.find((i) => i.id === first!.id)!.assigneeAgentId).toBe("agent-qa");
    expect(after.find((i) => i.id === second!.id)!.assigneeAgentId).toBe("agent-dev");
    expect((await env.comments(second!.id)).some((c) => c.body.includes("should hand off"))).toBe(true);
  });

  it("uses the company Jira connection token over api.atlassian.com", async () => {
    const env = await createEnv();
    seedTask(env);
    await env.sync();
    const jiraCalls = env.fake.requests.filter((r) => r.url.includes("/rest/api/3/"));
    expect(jiraCalls.length).toBeGreaterThan(0);
    for (const call of jiraCalls) {
      expect(call.url.startsWith(`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/`)).toBe(true);
      expect(call.authorization?.startsWith("Bearer ")).toBe(true);
    }
    expect(env.fake.requests.filter((r) => r.url.endsWith("/accessible-resources"))).toHaveLength(1);
  });

  it("supports basic auth as an alternative", async () => {
    const env = await createEnv({ authMode: "basic", email: "bot@example.com", apiToken: { type: "secret_ref", secretId: "secret-api-token" }, oauthAccessToken: undefined });
    seedTask(env);
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
    const call = env.fake.requests.find((r) => r.url.includes("/search/jql"))!;
    expect(call.url.startsWith(`${SITE}/rest/api/3/`)).toBe(true);
    expect(call.authorization?.startsWith("Basic ")).toBe(true);
  });

  it("reports invalid config in health and does not call Jira", async () => {
    const env = await createEnv({ oauthAccessToken: undefined });
    seedTask(env);
    await env.sync();
    expect(env.fake.requests).toHaveLength(0);
    const data = await env.harness.getData<{ configErrors: string[]; health: { status: string } }>("health", { companyId: COMPANY });
    expect(data.configErrors.join(" ")).toContain("oauthAccessToken");
    expect(data.health.status).toBe("error");
  });

  it("marks health degraded on auth failure without touching links", async () => {
    const env = await createEnv();
    seedTask(env);
    await env.sync();
    const original = env.fake.fetch;
    env.fake.fetch = async (url, init) => (url.includes("/search/jql") ? new Response("{}", { status: 401 }) : original(url, init));
    const plugin = (await import("../src/worker.js")).createJiraPlugin({ fetch: (u, i) => env.fake.fetch(u, i), now: env.clock.now });
    await plugin.definition.setup(env.harness.ctx);
    // The failed poll fails the job run, so the run history shows it (#49).
    await expect(env.sync()).rejects.toThrow(/jira sync failed for co-1: 1 error\(s\), last: Jira rejected credentials/);
    const data = await env.harness.getData<{ health: { status: string; lastError: { category: string } } }>("health", { companyId: COMPANY });
    expect(data.health.lastError.category).toBe("provider_auth");
    expect(await env.issues()).toHaveLength(1);
  });

  it("rejects webhooks with a bad signature and accepts signed ones", async () => {
    const env = await createEnv({ webhookSecret: { type: "secret_ref", secretId: "secret-hook" } });
    seedTask(env);
    const rawBody = JSON.stringify({ webhookEvent: "jira:issue_created", issue: { id: "10001", self: `${SITE}/rest/api/3/issue/10001` } });
    await env.plugin.definition.onWebhook!({ endpointKey: "jira", headers: { "X-Hub-Signature": "sha256=00" }, rawBody, requestId: "bad" });
    expect(await env.issues()).toHaveLength(0);
    const secret = "resolved:[object Object]";
    const signature = createHmac("sha256", secret).update(rawBody).digest("hex");
    await env.plugin.definition.onWebhook!({ endpointKey: "jira", headers: { "X-Hub-Signature": `sha256=${signature}` }, rawBody, requestId: "good" });
    expect(await env.issues()).toHaveLength(1);
  });

  it("ignores tasks outside the JQL and webhooks from other sites", async () => {
    const env = await createEnv();
    env.fake.addIssue({ id: "30001", key: "TMS-9", summary: "not a candidate", status: STATUSES.backlog });
    env.fake.candidates = (i) => i.id !== "30001";
    await env.plugin.definition.onWebhook!({ endpointKey: "jira", headers: {}, rawBody: JSON.stringify({ issue: { id: "30001", self: `${SITE}/x` } }), requestId: "a" });
    await env.plugin.definition.onWebhook!({ endpointKey: "jira", headers: {}, rawBody: JSON.stringify({ issue: { id: "30001", self: "https://evil.atlassian.net/x" } }), requestId: "b" });
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
  });
});
