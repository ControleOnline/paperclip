import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { BLOCKED_MIN_AGE_MS } from "../src/sync-engine.js";

// paperclip#348 class (a) (CON-1672): CON-1480, 1331, 1320, 1458, 1534, 1108,
// 1104, 1376 and 1115 sat blocked with their card back in Ready and the same
// owner. No rule reactivated them: the label route did not change, so nothing
// moved the task. The open column is the trigger: blocked -> todo with a wake,
// once per link per day.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy", "Backlog", "Blocked", "Done"];

async function blockedInReady(column = "Ready") {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels: [] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  expect(issue.assigneeAgentId).toBe("agent-dev");
  await env.updateIssue(issue.id, { status: "blocked", executionRunId: null, checkoutRunId: null });
  // A person moves the card from Blocked back to an operational column.
  env.fake.setColumn(1, column);
  env.wake.mockClear();
  return { env, issue };
}

/** First pass sees the block; after BLOCKED_MIN_AGE_MS the next pass acts. */
async function syncAged(env: Awaited<ReturnType<typeof createEnv>>) {
  await env.sync();
  env.clock.advance(BLOCKED_MIN_AGE_MS);
  await env.sync();
}

describe("a blocked agent task on a Ready/Working card returns to todo (paperclip#348 class a)", () => {
  it("leaves a block it has just seen (the agent blocked it moments ago)", async () => {
    const { env } = await blockedInReady();
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("blocked");
  });

  it("reactivates it for the route agent and wakes it once", async () => {
    const { env, issue } = await blockedInReady();
    await syncAged(env);
    const after = (await env.issues())[0]!;
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(env.wake.mock.calls.filter((c) => c[0] === issue.id)).toHaveLength(1);
  });

  it("also in Working", async () => {
    const { env } = await blockedInReady("Working");
    await syncAged(env);
    expect((await env.issues())[0]!.status).toBe("todo");
  });

  it("does it once per day: blocked again the same day stays blocked", async () => {
    const { env, issue } = await blockedInReady();
    await syncAged(env);
    await env.updateIssue(issue.id, { status: "blocked" });
    env.fake.setColumn(1, "Ready");
    await syncAged(env);
    expect((await env.issues())[0]!.status).toBe("blocked");
  });

  it("leaves a blocked task whose card is in Blocked", async () => {
    const { env } = await blockedInReady("Blocked");
    await syncAged(env);
    expect((await env.issues())[0]!.status).toBe("blocked");
  });
});
