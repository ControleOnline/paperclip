import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
import { LISTS } from "./fake-trello.js";

// #131: labels route and wake agents like lists (opt-in on Trello).
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Manager",
  labelsWake: true,
  rules: [
    { kind: "label", match: "dev", agentId: "agent-dev" },
    { kind: "label", match: "deploy", agentId: "agent-ops" },
  ],
};

type Env = Awaited<ReturnType<typeof createEnv>>;

function setLabels(env: Env, cardId: string, labels: string[]): void {
  const card = env.fake.cards.get(cardId)!;
  card.labels = labels.map((name, i) => ({ id: `label-${i}`, name }));
  card.dateLastActivity = env.clock.now().toISOString();
}

function wakesOf(env: Env, issueId: string) {
  return env.wake.mock.calls.filter((call) => call[0] === issueId);
}

describe("Trello label routing wakes agents (#131)", () => {
  it("imports and wakes a card a label routes, outside the open lists", async () => {
    const env = await createEnv({ routing });
    env.fake.addCard({ id: "c1", idShort: 1, name: "Task", list: LISTS.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(issue.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands the task to the new label's agent when the label is switched, reopening a finished round", async () => {
    const env = await createEnv({ routing });
    env.fake.addCard({ id: "c1", idShort: 1, name: "Task", list: LISTS.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.wake.mockClear();
    setLabels(env, "c1", ["deploy"]);
    await env.sync();
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.assigneeAgentId).toBe("agent-ops");
    expect(after.status).toBe("todo");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("hands the task to the remaining route when the label is removed", async () => {
    const env = await createEnv({ routing });
    env.fake.addCard({ id: "c1", idShort: 1, name: "Task", list: LISTS.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.wake.mockClear();
    setLabels(env, "c1", []);
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-triage");
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("wakes once when a label and the list change in the same event", async () => {
    const env = await createEnv({ routing, wakeDebounceSeconds: 0 });
    env.fake.addCard({ id: "c1", idShort: 1, name: "Task", list: LISTS.backlog, labels: ["dev"] });
    await env.sync();
    const issue = (await env.issues())[0]!;
    env.wake.mockClear();
    setLabels(env, "c1", ["deploy"]);
    env.fake.move("c1", LISTS.ready);
    await env.sync();
    expect(wakesOf(env, issue.id)).toHaveLength(1);
  });

  it("leaves labels alone when labels do not wake agents (default)", async () => {
    const env = await createEnv({ routing: { ...routing, labelsWake: undefined } });
    env.fake.addCard({ id: "c1", idShort: 1, name: "Task", list: LISTS.backlog, labels: ["dev"] });
    await env.sync();
    expect(await env.issues()).toHaveLength(0);
    expect(env.wake).not.toHaveBeenCalled();
  });
});
