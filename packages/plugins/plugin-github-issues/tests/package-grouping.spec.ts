import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { normalizeTitle, parsePackages, parentTitle, seriesKey, siblingsOf, type PackageEntry } from "../src/packaging.js";

// #311: loose issues with evident siblings enter as one package, under a
// parent issue, without manual work. Queue, admission and parallelism do not change.

const base = {
  syncMode: "bidirectional",
  labels: [],
  repositories: ["app", "web"],
};

function entry(repository: string, number: number, title: string, extra: Record<string, unknown> = {}): PackageEntry {
  return { repository, raw: { id: number, number, title, state: "open", created_at: "2026-12-18T18:49:00Z", ...extra } as PackageEntry["raw"] };
}

describe("packaging rules", () => {
  it("normalizes titles and reads series markers", () => {
    expect(normalizeTitle("Renomear referências agents-mcp → agents-brain-community")).toBe(normalizeTitle("renomear  referencias agents-mcp -> agents-brain-community"));
    expect(seriesKey("[ia 3/8] Atendimento por IA")).toBe("ia/8");
    expect(seriesKey("[IA 7/8] Outra parte")).toBe("ia/8");
    expect(seriesKey("Sem série")).toBeNull();
    expect(normalizeTitle("[ia 3/8] Atendimento")).toBe("atendimento");
  });

  it("groups the same title only across repositories", () => {
    const a = entry("acme/app", 1, "Renomear referências");
    const b = entry("acme/web", 2, "Renomear referências");
    const c = entry("acme/app", 3, "Renomear referências");
    expect(siblingsOf(a, [a, b, c], parsePackages({}))?.kind).toBe("title");
    expect(siblingsOf(a, [a, b, c], parsePackages({}))?.members).toHaveLength(3);
    expect(siblingsOf(a, [a, c], parsePackages({}))).toBeNull();
  });

  it("groups a series in one repository", () => {
    const issues = [1, 2, 3].map((n) => entry("acme/api", n, `[ia ${n}/8] parte ${n}`));
    const group = siblingsOf(issues[1]!, issues, parsePackages({}));
    expect(group?.kind).toBe("series");
    expect(group?.members.map((m) => m.raw.number)).toEqual([1, 2, 3]);
    expect(parentTitle(group!)).toBe("[pacote] [ia 1-8] parte 1");
  });

  it("leaves out children and parents, and needs an author and enough issues for a batch", () => {
    const loose = entry("acme/app", 1, "Renomear");
    const child = entry("acme/web", 2, "Renomear", { parent_issue_url: "https://api.github.com/repos/acme/app/issues/9" });
    const parent = entry("acme/web", 3, "Renomear", { sub_issues_summary: { total: 2 } });
    expect(siblingsOf(loose, [loose, child, parent], parsePackages({}))).toBeNull();
    const by = (n: number, minute: number) => entry("acme/app", 10 + n, `Coisa ${n}`, { user: { login: "luizkim" }, created_at: `2026-12-18T18:${String(minute).padStart(2, "0")}:00Z` });
    expect(siblingsOf(by(1, 49), [by(1, 49), by(2, 50)], parsePackages({}))).toBeNull();
    expect(siblingsOf(by(1, 49), [by(1, 49), by(2, 50), by(3, 52)], parsePackages({}))?.kind).toBe("batch");
    expect(siblingsOf(by(1, 49), [by(1, 49), by(2, 50), by(3, 59)], parsePackages({}))).toBeNull();
  });
});

describe("package grouping in the sync (#311)", () => {
  it("creates the parent with the same-title siblings as sub-issues and still imports them", async () => {
    const env = await createEnv(base);
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Renomear referências agents-mcp" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Renomear referências agents-mcp" });
    env.fake.addIssue({ number: 3, repo: "acme/app", title: "Outra coisa" });
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(1);
    const parent = env.fake.createdIssues[0]!;
    expect(parent.repo).toBe("acme/app");
    expect(parent.title).toBe("[pacote] Renomear referências agents-mcp");
    expect(parent.body).toContain("acme/web#2");
    expect(env.fake.childrenOf(parent).map((i) => `${i.repo}#${i.number}`).sort()).toEqual(["acme/app#1", "acme/web#2"]);
    expect(env.fake.byNumber("acme/app", 3).parentId).toBeUndefined();
    const titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("acme/app#1"))).toBe(true);
    expect(titles.some((t) => t.includes("acme/web#2"))).toBe(true);
    // A second sync does not group again.
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(1);
  });

  // QA #311 bloqueio 1: the webhook path must not import a loose sibling alone.
  it("a webhook holds a loose issue with a sibling for the poll, which groups both", async () => {
    const env = await createEnv(base);
    await env.sync();
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Renomear referências" });
    const gh = env.fake.addIssue({ number: 2, repo: "acme/web", title: "Renomear referências" });
    const event = JSON.stringify({ action: "opened", issue: { number: gh.number }, repository: { full_name: "acme/web", owner: { login: "acme" } } });
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "issues" }, rawBody: event, requestId: "w1" });
    expect(env.fake.searches.some((q) => q.includes("org:acme"))).toBe(true);
    expect(await env.issues()).toHaveLength(0);
    expect(env.fake.createdIssues).toHaveLength(0);
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(1);
    expect(env.fake.childrenOf(env.fake.createdIssues[0]!)).toHaveLength(2);
    expect(await env.issues()).toHaveLength(2);
  });

  it("a webhook still imports a loose issue without siblings at once", async () => {
    const env = await createEnv(base);
    await env.sync();
    const gh = env.fake.addIssue({ number: 1, repo: "acme/app", title: "Tarefa única" });
    const event = JSON.stringify({ action: "opened", issue: { number: gh.number }, repository: { full_name: "acme/app", owner: { login: "acme" } } });
    await env.plugin.definition.onWebhook!({ endpointKey: "github", headers: { "X-GitHub-Event": "issues" }, rawBody: event, requestId: "w1" });
    expect(await env.issues()).toHaveLength(1);
  });

  // QA #311 bloqueio 2: an imported task keeps syncing while its new sibling waits.
  it("in alert mode a linked sibling keeps syncing; only the new one waits", async () => {
    const env = await createEnv({ ...base, importBody: "full", packages: { grouping: "alert", alertAgentId: "agent-triage" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa", body: "Escopo inicial" });
    await env.sync();
    const [a] = await env.issues();
    expect(a!.title).toContain("acme/app#1");
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    env.fake.touch(1, { body: "Escopo novo" }, "acme/app");
    await env.sync();
    const issues = await env.issues();
    expect(issues.find((i) => i.id === a!.id)?.description).toContain("Escopo novo");
    expect(issues.some((i) => i.title.includes("acme/web#2"))).toBe(false);
    const alert = issues.find((i) => i.assigneeAgentId === "agent-triage");
    expect(alert?.description).toContain("acme/web#2");
  });

  it("closes a parent that got no child and only alerts on the next passes", async () => {
    const env = await createEnv({ ...base, packages: { alertAgentId: "agent-triage" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    const holder = env.fake.addIssue({ number: 9, repo: "acme/other", title: "Outro pai" });
    // Both already have a parent on GitHub that the pass does not see: every attach fails.
    const realFetch = env.fake.fetch;
    env.fake.fetch = async (url, init) => (/\/sub_issues$/.test(new URL(url).pathname) && init?.method === "POST" ? new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 }) : realFetch(url, init));
    void holder;
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(1);
    expect(env.fake.createdIssues[0]!.state).toBe("closed");
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(1);
    expect((await env.issues()).map((i) => i.assigneeAgentId)).toEqual(["agent-triage"]);
  });

  it("puts the parent in the configured repository", async () => {
    const env = await createEnv({ ...base, packages: { parentRepository: "web" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    await env.sync();
    expect(env.fake.createdIssues[0]!.repo).toBe("acme/web");
  });

  it("in alert mode holds the loose siblings and alerts the Manager", async () => {
    const env = await createEnv({ ...base, packages: { grouping: "alert", alertAgentId: "agent-triage" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(0);
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    expect(issues[0]!.assigneeAgentId).toBe("agent-triage");
    expect(issues[0]!.description).toContain("acme/web#2");
    // Once a person groups them, they enter and the alert closes.
    const parent = env.fake.addIssue({ number: 10, repo: "acme/app", title: "Pacote manual" });
    env.fake.touch(1, { parentId: parent.id }, "acme/app");
    env.fake.touch(2, { parentId: parent.id }, "acme/web");
    await env.sync();
    const after = await env.issues();
    expect(after.find((i) => i.id === issues[0]!.id)?.status).toBe("done");
    expect(after.some((i) => i.title.includes("acme/web#2"))).toBe(true);
  });

  it("only alerts when it cannot write to GitHub", async () => {
    const env = await createEnv({ ...base, syncMode: "import_only", packages: { alertAgentId: "agent-triage" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(0);
    expect((await env.issues()).map((i) => i.assigneeAgentId)).toEqual(["agent-triage"]);
  });

  it("lets a batch go on and alerts the Manager once", async () => {
    const env = await createEnv({ ...base, packages: { alertAgentId: "agent-triage" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Primeira", author: "luizkim" });
    env.fake.addIssue({ number: 2, repo: "acme/app", title: "Segunda", author: "luizkim" });
    env.fake.addIssue({ number: 3, repo: "acme/web", title: "Terceira", author: "luizkim" });
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(0);
    const issues = await env.issues();
    expect(issues).toHaveLength(4);
    const alerts = issues.filter((i) => i.title.startsWith("Possível pacote"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.assigneeAgentId).toBe("agent-triage");
    await env.sync();
    expect((await env.issues()).filter((i) => i.title.startsWith("Possível pacote"))).toHaveLength(1);
  });

  it("without a Manager agent keeps the alert in the connector health", async () => {
    const env = await createEnv({ ...base, packages: { grouping: "alert" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
  });

  it("does nothing when grouping is off", async () => {
    const env = await createEnv({ ...base, packages: { grouping: "off" } });
    env.fake.addIssue({ number: 1, repo: "acme/app", title: "Mesma tarefa" });
    env.fake.addIssue({ number: 2, repo: "acme/web", title: "Mesma tarefa" });
    await env.sync();
    expect(env.fake.createdIssues).toHaveLength(0);
    expect(await env.issues()).toHaveLength(2);
  });

  it("with executeAsOne the parent's task carries the children, which get no task", async () => {
    const env = await createEnv({ ...base, packages: { executeAsOne: true } });
    const parent = env.fake.addIssue({ number: 1, repo: "acme/app", title: "Pacote" });
    const a = env.fake.addIssue({ number: 2, repo: "acme/app", title: "Filha A" });
    const b = env.fake.addIssue({ number: 3, repo: "acme/web", title: "Filha B" });
    a.parentId = parent.id;
    b.parentId = parent.id;
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    expect(issues[0]!.title).toContain("acme/app#1");
    expect(issues[0]!.description).toContain("## Pacote");
    expect(issues[0]!.description).toContain("acme/web#3 Filha B");
  });

  it("without executeAsOne each child keeps its own task", async () => {
    const env = await createEnv(base);
    const parent = env.fake.addIssue({ number: 1, repo: "acme/app", title: "Pacote" });
    const a = env.fake.addIssue({ number: 2, repo: "acme/app", title: "Filha A" });
    a.parentId = parent.id;
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => !(i.description ?? "").includes("## Pacote"))).toBe(true);
  });
});
