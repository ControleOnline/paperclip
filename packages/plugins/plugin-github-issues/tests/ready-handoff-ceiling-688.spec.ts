import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { OWNER } from "./fake-github.js";

// agents-brain-community#688 (R08): api-platform-integration#486 was handed
// from Developer to QA (labels) while its card sat in Ready. The plugin
// reassigned and woke QA at once, the QA run started and the hand-on took the
// card to Working as the 6th card (6/5). A label hand-off on a Ready card now
// waits in Ready while the rest of the board fills maxWorking, and goes ahead
// on the first pass after a slot frees.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy", "Backlog", "Blocked", "Done"];

async function board() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    admission: { maxWorking: 1 },
    routing: {
      triageAgentId: "agent-triage",
      rules: [{ kind: "repository", match: `${OWNER}/app`, agentId: "agent-dev" }],
    },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  // Card 2 sits in Ready; the Developer finished its round (no slot held).
  env.fake.addIssue({ number: 2, title: "Ready card", labels: ["agent:developer"] });
  env.fake.setColumn(2, "Ready");
  await env.sync();
  const ready = (await env.issues()).find((i) => i.title.includes("Ready card"))!;
  expect(ready.assigneeAgentId).toBe("agent-dev");
  await env.updateIssue(ready.id, { status: "done", executionRunId: null, checkoutRunId: null });
  // The board read uses the status the last pass synced: one pass records "done".
  await env.sync();
  // Card 1 is admitted from Ready (admission only takes Ready cards), then
  // goes live in Working and takes the only slot.
  env.fake.addIssue({ number: 1, title: "Working card", labels: ["agent:developer"] });
  env.fake.setColumn(1, "Ready");
  await env.sync();
  env.fake.setColumn(1, "Working");
  await env.sync();
  const working = (await env.issues()).find((i) => i.title.includes("Working card"))!;
  await env.updateIssue(working.id, { status: "in_progress", executionRunId: "run-w" });
  return { env, ready, working };
}

function wakesOf(env: Awaited<ReturnType<typeof createEnv>>, issueId: string) {
  return env.wake.mock.calls.filter((call) => call[0] === issueId);
}

describe("label hand-off on a Ready card respects the Working ceiling (agents-brain-community#688, R08)", () => {
  it("holds the hand-off while Working is full and applies it once a slot frees", async () => {
    const { env, ready, working } = await board();
    env.wake.mockClear();
    env.fake.touch(2, { labels: ["agent:qa"] });
    await env.sync();
    await env.sync();
    let card = (await env.issues()).find((i) => i.id === ready.id)!;
    expect(card.assigneeAgentId).toBe("agent-dev");
    expect(wakesOf(env, ready.id)).toHaveLength(0);

    // The Working card goes to In Review: the slot frees.
    await env.updateIssue(working.id, { status: "done", executionRunId: null });
    env.fake.setColumn(1, "In Review");
    await env.sync();
    await env.sync();
    card = (await env.issues()).find((i) => i.id === ready.id)!;
    expect(card.assigneeAgentId).toBe("agent-qa");
    expect(wakesOf(env, ready.id).length).toBeGreaterThan(0);
  });

  it("never holds a hand-off on a Working card (it keeps its slot)", async () => {
    const { env, working } = await board();
    await env.updateIssue(working.id, { status: "in_progress", executionRunId: null });
    env.fake.touch(1, { labels: ["agent:qa"] });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === working.id)!.assigneeAgentId).toBe("agent-qa");
  });
});
