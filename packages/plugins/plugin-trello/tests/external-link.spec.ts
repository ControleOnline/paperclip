import { describe, expect, it } from "vitest";
import { LISTS } from "./fake-trello.js";
import { COMPANY, createEnv } from "./env.js";

describe("issue external link (#69)", () => {
  it("fills the link with the Trello card on import and backfills older issues", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.externalUrl).toBe("https://trello.com/c/card-1/1");
    await env.harness.ctx.issues.update(issue.id, { externalUrl: null }, COMPANY);
    await env.sync();
    expect((await env.issues())[0]!.externalUrl).toBe("https://trello.com/c/card-1/1");
  });
});

describe("external link backfill (#69)", () => {
  it("links finished and link-less cards imported before the field, once", async () => {
    const env = await createEnv();
    env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
    await env.sync();
    const issue = (await env.issues())[0]!;
    const orphan = await env.harness.ctx.issues.create({
      companyId: COMPANY, title: "Old card", status: "done", originKind: issue.originKind as never, originId: "trello:oldcard9",
    });
    await env.harness.ctx.issues.update(issue.id, { status: "done", externalUrl: null }, COMPANY);
    await env.harness.ctx.state.delete({ scopeKind: "company", scopeId: COMPANY, namespace: "trello", stateKey: "external-url-backfill:v1:trello" });
    await env.sync();
    const after = new Map((await env.issues()).map((i) => [i.id, i]));
    expect(after.get(issue.id)!.externalUrl).toBe("https://trello.com/c/card-1/1");
    expect(after.get(orphan.id)!.externalUrl).toBe("https://trello.com/c/oldcard9");
  });
});
