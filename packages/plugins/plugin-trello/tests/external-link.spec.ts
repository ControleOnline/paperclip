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
