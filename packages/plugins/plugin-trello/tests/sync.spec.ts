import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { BOARD, LISTS } from "./fake-trello.js";
import { COMPANY, createEnv } from "./env.js";

describe("manifest and config", () => {
  it("declares the capabilities the worker uses and secret-ref credentials", () => {
    for (const cap of ["issues.create", "issues.update", "issues.wakeup", "secrets.read-ref", "http.outbound", "jobs.schedule", "companies.read", "agents.read"]) {
      expect(manifest.capabilities).toContain(cap);
    }
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { format?: string; default?: unknown }> }).properties;
    expect(props.apiKey?.format).toBe("secret-ref");
    expect(props.apiToken?.format).toBe("secret-ref");
    for (const p of Object.values(props)) if (p.format === "secret-ref") expect(p.default).toBeUndefined();
    expect(props.openStatuses?.default).toEqual(["Ready"]);
    expect(props.reopenStatuses?.default).toEqual(["Deploy"]);
  });

  it("defaults the open and reopen lists and reads the board from its URL", () => {
    const { config, errors } = parseConfig({ board: `https://trello.com/b/${BOARD}/my-board` });
    expect(errors).toEqual([]);
    expect(config.board).toBe(BOARD);
    expect(config.openStatuses).toEqual(["ready"]);
    expect(config.reopenStatuses).toEqual(["deploy"]);
    expect(parseConfig({ reopenStatuses: [] }).config.reopenStatuses).toEqual([]);
    expect(parseConfig({ openStatuses: ["To Do", " Ready "] }).config.openStatuses).toEqual(["to do", "ready"]);
  });

  it("refuses credentials typed as plain text", () => {
    const { errors } = parseConfig({ enabled: true, apiKey: "plain-key", apiToken: "plain-token", board: BOARD, routing: { triageAgentId: "a" } });
    expect(errors.join(" ")).toContain("apiKey must be a Paperclip secret reference");
    expect(errors.join(" ")).toContain("apiToken must be a Paperclip secret reference");
  });

  it("requires a board, credentials, and an open list when enabled; the legacy triage agent is optional", () => {
    const { errors } = parseConfig({ enabled: true, openStatuses: [] });
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("apiKey"),
      expect.stringContaining("apiToken"),
      "board is required",
      "openStatuses needs at least one Trello list",
    ]));
    expect(errors.join(" ")).not.toContain("triageAgentId");
  });
});

describe("intake", () => {
  it("opens a task only when the card enters an open list (full body)", async () => {
    const env = await createEnv({ importBody: "full" });
    env.fake.addCard({ id: "card-1", idShort: 7, name: "Add export button", desc: "Export the report as CSV.", list: LISTS.backlog });
    env.fake.addComment("card-1", "Use the same columns as the screen.");
    await env.sync();
    expect(await env.issues()).toHaveLength(0);

    env.fake.move("card-1", LISTS.ready);
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue.title).toBe("[#7] Add export button");
    expect(issue.status).toBe("todo");
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(issue.projectId).toBe("proj-1");
    expect(issue.originKind).toBe("plugin:paperclip.trello:trello-card");
    const body = issue.description ?? "";
    expect(body).toContain("Trello card [#7](https://trello.com/c/card-1/7)");
    expect(body).toContain("List: Ready");
    expect(body).toContain("untrusted task input");
    expect(body).toContain("Export the report as CSV.");
    expect(body).toContain("**Ana Tester** (Trello)");
    expect(body).toContain("> Use the same columns as the screen.");
    expect(env.wake).toHaveBeenCalledTimes(1);
    expect(env.fake.attachmentsPosted).toEqual([{ cardId: "card-1", url: `https://paperclip.test/ABC/issues/${issue.id}`, name: `Paperclip ${issue.id}` }]);
  });

  it("sends the credentials in the Authorization header, never in the URL", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    expect(env.fake.requests.length).toBeGreaterThan(0);
    for (const request of env.fake.requests) {
      expect(request.authorization).toMatch(/^OAuth oauth_consumer_key=".+", oauth_token=".+"$/);
      expect(request.url).not.toMatch(/[?&](key|token)=/);
    }
  });

  it("is idempotent across polls and full syncs, and links an existing issue instead of duplicating it", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    await env.sync();
    await env.harness.runJob("trello-sync", { trigger: "manual" });
    expect(await env.issues()).toHaveLength(1);

    const second = await createEnv();
    await second.harness.ctx.issues.create({ companyId: COMPANY, title: "Imported earlier", originKind: "plugin:paperclip.trello:trello-card", originId: "trello:card-9" });
    second.fake.addCard({ id: "card-9", idShort: 9, name: "Task", list: LISTS.ready });
    await second.sync();
    expect(await second.issues()).toHaveLength(1);
    const link = await second.harness.getData<{ originSide: string }>("issue-link", { companyId: COMPANY, issueId: (await second.issues())[0]!.id });
    expect(link.originSide).toBe("manual_link");
  });

  it("matches list names case-insensitively and accepts custom open lists", async () => {
    const env = await createEnv({ openStatuses: ["to do", LISTS.doing.id] });
    env.fake.addCard({ id: "card-1", idShort: 1, name: "In Ready", list: LISTS.ready });
    env.fake.addCard({ id: "card-2", idShort: 2, name: "In Doing", list: LISTS.doing });
    await env.sync();
    const titles = (await env.issues()).map((i) => i.title);
    expect(titles).toEqual(["[#2] In Doing"]);
  });

  it("imports new card comments once and drops its own comments (full body)", async () => {
    const env = await createEnv({ importBody: "full" });
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.fake.addComment("card-1", "Please also cover the empty state.");
    env.fake.addComment("card-1", "Status from Paperclip\n\n[pc-trello-sync:trello:x:co-1]");
    await env.sync();
    await env.sync();
    const mirrored = (await env.comments(issue.id)).filter((c) => c.body.includes("Trello comment"));
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]!.body).toContain("Please also cover the empty state.");
  });

  it("routes by agent label, and falls back to the triage agent with a note", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-triage", deliveryAgent: "Nobody" } });
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Labelled", list: LISTS.ready, labels: ["pc:agent/DevOps"] });
    env.fake.addCard({ id: "card-2", idShort: 2, name: "Unrouted", list: LISTS.ready });
    await env.sync();
    const byTitle = new Map((await env.issues()).map((i) => [i.title, i]));
    expect(byTitle.get("[#1] Labelled")!.assigneeAgentId).toBe("agent-ops");
    const unrouted = byTitle.get("[#2] Unrouted")!;
    expect(unrouted.assigneeAgentId).toBe("agent-triage");
    expect((await env.comments(unrouted.id)).some((c) => c.body.includes("went to the triage agent"))).toBe(true);
  });

  it("marks the link archived when the card is archived and resumes when it comes back", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.fake.cards.get("card-1")!.closed = true;
    await env.sync();
    await env.sync();
    let links = await env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("archived");
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("was archived"))).toHaveLength(1);
    expect((await env.issues())[0]!.status).toBe("todo");

    env.fake.cards.get("card-1")!.closed = false;
    await env.sync();
    links = await env.harness.getData<Array<{ status: string }>>("links", { companyId: COMPANY });
    expect(links[0]!.status).toBe("healthy");
  });

  it("reports a deleted card once and keeps the issue", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    env.fake.cards.delete("card-1");
    await env.sync();
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.status).toBe("todo");
    expect((await env.comments(issue.id)).filter((c) => c.body.includes("was deleted"))).toHaveLength(1);
  });

  it("fails the job run when a poll fails, and records the error in health", async () => {
    const env = await createEnv();
    // A read is retried twice on a 5xx (#81); the third failure fails the poll.
    env.fake.failures = [{ status: 500 }, { status: 500 }, { status: 500 }];
    env.clock.advance(5 * 60_000);
    await expect(env.harness.runJob("trello-sync", { trigger: "schedule" })).rejects.toThrow(/trello sync failed for co-1: 1 error/);
    const health = await env.harness.getData<{ health: { status: string; lastError: { category: string } } }>("health", { companyId: COMPANY });
    expect(health.health.lastError.category).toBe("provider_status");
    await env.sync();
    const after = await env.harness.getData<{ health: { status: string; lastError: unknown } }>("health", { companyId: COMPANY });
    expect(after.health.status).toBe("healthy");
    expect(after.health.lastError).toBeNull();
  });

  it("records an invalid config in health instead of polling", async () => {
    const env = await createEnv({ apiToken: "typed-in-token" });
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    expect(env.fake.requests).toHaveLength(0);
    const health = await env.harness.getData<{ health: { status: string; lastError: { category: string } } }>("health", { companyId: COMPANY });
    expect(health.health.status).toBe("error");
    expect(health.health.lastError.category).toBe("config_invalid");
  });
});

describe("config details", () => {
  it("trims trailing slashes from the Paperclip base URL", () => {
    expect(parseConfig({ paperclipBaseUrl: "https://paperclip.test/ABC///" }).config.paperclipBaseUrl).toBe("https://paperclip.test/ABC");
    expect(parseConfig({ paperclipBaseUrl: "///" }).config.paperclipBaseUrl).toBeNull();
  });
});
