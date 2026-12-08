import { describe, expect, it } from "vitest";
import { LISTS } from "./fake-trello.js";
import { COMPANY, createEnv } from "./env.js";

async function imported(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addCard({ id: "card-1", idShort: 1, name: "Task", list: LISTS.ready });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.harness.ctx.issues.createComment(issue.id, "Implemented the export and the tests pass.", COMPANY, { authorAgentId: "agent-dev" });
  return { env, issue };
}

describe("write-back", () => {
  it("moves the card to the mapped list and posts progress and result comments", async () => {
    const { env, issue } = await imported();
    await env.updateIssue(issue.id, { status: "in_progress" });
    expect(env.fake.cards.get("card-1")!.idList).toBe(LISTS.doing.id);
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.moves).toEqual([
      { cardId: "card-1", listId: LISTS.doing.id },
      { cardId: "card-1", listId: LISTS.review.id },
    ]);
    const posted = env.fake.postedComments("card-1");
    expect(posted).toHaveLength(2);
    expect(posted[0]).toContain("Developer via Paperclip started work on this card.");
    expect(posted[1]).toContain("Developer via Paperclip: work is ready for review.");
    expect(posted[1]).toContain("Implemented the export");
    expect(posted[1]).toContain("[pc-trello-sync:");
  });

  it("does not repeat on replayed events and does not import its own comments or moves", async () => {
    const { env, issue } = await imported();
    await env.updateIssue(issue.id, { status: "in_review" });
    await env.harness.emit("issue.updated", {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
    await env.sync();
    await env.sync();
    expect(env.fake.moves).toHaveLength(1);
    expect(env.fake.postedComments("card-1")).toHaveLength(1);
    const mirrored = (await env.comments(issue.id)).filter((c) => c.body.includes("Trello comment") || c.body.includes("moved from"));
    expect(mirrored).toHaveLength(0);
    expect((await env.issues())[0]!.status).toBe("in_review");
  });

  it("never writes to Trello in import_only mode", async () => {
    const { env, issue } = await imported({ syncMode: "import_only" });
    await env.updateIssue(issue.id, { status: "in_review" });
    await env.sync();
    expect(env.fake.writes()).toHaveLength(0);
  });

  it("respects the comment and move toggles", async () => {
    const { env, issue } = await imported({ writeBack: { postBacklink: false, postProgressComments: false, postResultComment: false, moveCards: false, lists: [{ paperclipStatus: "in_review", list: "Review" }] } });
    await env.updateIssue(issue.id, { status: "in_progress" });
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.writes()).toHaveLength(0);
  });

  it("notes a mapped list that is missing from the board", async () => {
    const { env, issue } = await imported({ writeBack: { lists: [{ paperclipStatus: "in_review", list: "QA" }] } });
    await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.moves).toHaveLength(0);
    expect(env.fake.postedComments("card-1")[0]).toContain('The configured list "QA" does not exist on the board.');
  });
});
