import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// #595: N cards in Deploy are published together. The agent is woken ONCE per
// batch, on the oldest card; the wake reason and a comment list every card.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [{ kind: "project_column", match: "Deploy", agentId: "agent-qa" }],
};
const COLUMNS = ["Ready", "Working", "Deploy", "Done"];
const config = () => ({
  runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing,
  admission: { dispatchOnPoll: true },
});
type Env = Awaited<ReturnType<typeof createEnv>>;
async function setup() {
  const env = await createEnv(config());
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  return env;
}
function card(env: Env, number: number, column = "Deploy") {
  env.fake.addIssue({ number, title: `Card ${number}`, labels: ["paperclip"] });
  env.fake.setColumn(number, column);
}
const deployWakes = (env: Env) => env.wake.mock.calls.filter((c) => (c[2] as { reason: string }).reason.startsWith("github_deploy_column"));

describe("Deploy batch wake (#595)", () => {
  it("wakes once for N Deploy cards, on the oldest, listing all of them", async () => {
    const env = await setup();
    card(env, 1);
    card(env, 2);
    card(env, 3);
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(3);
    for (const i of issues) {
      expect(i.assigneeAgentId).toBe("agent-qa");
      expect(i.status).toBe("todo");
    }
    expect(env.wake.mock.calls).toHaveLength(1);
    const [issueId, , opts] = env.wake.mock.calls[0]!;
    const lead = issues.find((i) => i.id === issueId)!;
    for (const i of issues) expect(String(lead.createdAt) <= String(i.createdAt)).toBe(true);
    const reason = (opts as { reason: string }).reason;
    for (const i of issues) expect(reason).toContain(String(i.identifier ?? i.id));
    for (const n of [1, 2, 3]) expect(reason).toContain(`#${n}`);
    const note = (await env.comments(lead.id)).find((c) => c.body.includes("Deploy batch"));
    expect(note).toBeTruthy();
    for (const n of [1, 2, 3]) expect(note!.body).toContain(`#${n}`);
  });

  it("does not wake again while the set of cards is unchanged", async () => {
    const env = await setup();
    card(env, 1);
    card(env, 2);
    await env.sync();
    expect(deployWakes(env)).toHaveLength(1);
    env.wake.mockClear();
    await env.sync();
    await env.sync();
    expect(env.wake.mock.calls).toHaveLength(0);
  });

  it("does not wake a new batch while the agent has a Deploy run in progress", async () => {
    const env = await setup();
    card(env, 1);
    await env.sync();
    const first = (await env.issues())[0]!;
    await env.updateIssue(first.id, { status: "in_progress", executionRunId: "run-1" });
    env.wake.mockClear();
    card(env, 2);
    await env.sync();
    expect(env.wake.mock.calls).toHaveLength(0);
  });

  it("wakes once more for a new card after the batch run finished", async () => {
    const env = await setup();
    card(env, 1);
    card(env, 2);
    await env.sync();
    for (const i of await env.issues()) await env.updateIssue(i.id, { status: "done" });
    env.wake.mockClear();
    await env.sync();
    expect(env.wake.mock.calls).toHaveLength(0);

    card(env, 3);
    await env.sync();
    expect(env.wake.mock.calls).toHaveLength(1);
    const reason = (env.wake.mock.calls[0]![2] as { reason: string }).reason;
    expect(reason).toContain("#3");
    expect(reason).not.toContain("#1");
    await env.sync();
    expect(env.wake.mock.calls).toHaveLength(1);
  });

  it("a card that moves into Deploy later joins a fresh batch with one wake", async () => {
    const env = await setup();
    card(env, 1, "Ready");
    card(env, 2, "Ready");
    await env.sync();
    env.wake.mockClear();
    env.fake.setColumn(1, "Deploy");
    env.fake.setColumn(2, "Deploy");
    await env.sync();
    expect(deployWakes(env)).toHaveLength(1);
    const reason = (deployWakes(env)[0]![2] as { reason: string }).reason;
    expect(reason).toContain("#1");
    expect(reason).toContain("#2");
  });
});
