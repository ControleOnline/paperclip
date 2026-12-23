import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// agents-brain-community#595 (temporary): a card in Deploy is the owner's order
// to publish now. A project_column rule routes it; admission, the stage gate and
// the exclusive agent never hold it, dispatch wakes it while the agent holds
// another task, and a card that moves to Deploy reopens a finished issue. QA
// stands in for DevOps.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [
    { kind: "label", match: "agent:qa", agentId: "agent-qa" },
    { kind: "project_column", match: "Deploy", agentId: "agent-qa" },
  ],
};
const COLUMNS = ["Ready", "Working", "Deploy", "Done"];
const OPTIONS = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
const config = (admission: Record<string, unknown> = { maxOpenPerAgent: 1, dispatchOnPoll: true }) => ({
  runMode: "symphony_compatible", project: { number: 7, columns: COLUMNS }, openStatuses: ["Ready"], routing, admission,
});
type Env = Awaited<ReturnType<typeof createEnv>>;
function card(env: Env, number: number, title: string, column: string, labels: string[] = ["paperclip"]) {
  env.fake.addIssue({ number, title, labels });
  env.fake.setColumn(number, column);
}
const reasons = (env: Env) => env.wake.mock.calls.map((c) => (c[2] as { reason: string }).reason);

describe("Deploy bypass (#595)", () => {
  it("imports Deploy cards past maxOpenPerAgent while the agent holds another task", async () => {
    const env = await createEnv(config());
    env.fake.projectOptions = OPTIONS;
    card(env, 1, "Held by QA", "Ready", ["paperclip", "agent:qa"]);
    await env.sync();
    expect(await env.issues()).toHaveLength(1);
    card(env, 2, "Ready, queued behind QA", "Ready", ["paperclip", "agent:qa"]);
    card(env, 3, "Deploy one", "Deploy");
    card(env, 4, "Deploy two", "Deploy");
    await env.sync();
    const issues = await env.issues();
    const titles = issues.map((i) => i.title);
    expect(titles.some((t) => t.includes("Deploy one"))).toBe(true);
    expect(titles.some((t) => t.includes("Deploy two"))).toBe(true);
    // The ordinary card stays deferred by maxOpenPerAgent.
    expect(titles.some((t) => t.includes("queued behind QA"))).toBe(false);
    for (const i of issues.filter((i) => i.title.includes("Deploy"))) {
      expect(i.assigneeAgentId).toBe("agent-qa");
      expect(i.status).toBe("todo");
    }
  });

  it("is not held by an exclusive agent that works", async () => {
    const env = await createEnv(config({ exclusiveAgent: "Developer" }));
    env.fake.projectOptions = OPTIONS;
    card(env, 1, "Developer task", "Ready");
    await env.sync();
    const dev = (await env.issues())[0]!;
    await env.updateIssue(dev.id, { status: "in_progress", executionRunId: "run-1" });
    card(env, 2, "Deploy one", "Deploy");
    card(env, 3, "Other QA task", "Ready", ["paperclip", "agent:qa"]);
    await env.sync();
    const titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("Deploy one"))).toBe(true);
    expect(titles.some((t) => t.includes("Other QA task"))).toBe(false);
  });

  it("dispatches a Deploy task first even though the agent holds an older todo task", async () => {
    const env = await createEnv(config({ dispatchOnPoll: true }));
    env.fake.projectOptions = OPTIONS;
    card(env, 1, "Older QA task", "Ready", ["paperclip", "agent:qa"]);
    await env.sync();
    env.wake.mockClear();
    card(env, 2, "Deploy one", "Deploy");
    await env.sync();
    const all = await env.issues();
    const older = all.find((i) => i.title.includes("Older QA task"))!;
    const deploy = all.find((i) => i.title.includes("Deploy one"))!;
    expect(older.status).toBe("todo");
    // The Deploy batch (one wake, batched in deploy-batch-595.spec.ts) is woken before the older task.
    expect(env.wake.mock.calls[0]?.[0]).toBe(deploy.id);
    expect((env.wake.mock.calls[0]?.[2] as { reason: string }).reason.startsWith("github_deploy_column")).toBe(true);
  });

  it("reopens a done issue and sends it to the Deploy agent when its card moves to Deploy", async () => {
    const env = await createEnv(config());
    env.fake.projectOptions = OPTIONS;
    card(env, 1, "Delivered earlier", "Ready");
    await env.sync();
    const first = (await env.issues())[0]!;
    expect(first.assigneeAgentId).toBe("agent-dev");
    await env.updateIssue(first.id, { status: "done" });
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");

    env.fake.setColumn(1, "Deploy");
    env.wake.mockClear();
    await env.sync();
    const reopened = (await env.issues())[0]!;
    expect(reopened.status).toBe("todo");
    expect(reopened.assigneeAgentId).toBe("agent-qa");
    expect((await env.comments(first.id)).some((c) => c.body.includes("ordered publication now"))).toBe(true);
    expect(reasons(env).some((r) => r.startsWith("github_deploy_column"))).toBe(true);

    // The agent publishes and finishes while the card is still in Deploy: no loop.
    await env.updateIssue(first.id, { status: "done" });
    await env.sync();
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");

    // Leaving and re-entering the column orders it again.
    env.fake.setColumn(1, "Working");
    await env.sync();
    env.fake.setColumn(1, "Deploy");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
  });

  it("reopens a cancelled issue assigned elsewhere", async () => {
    const env = await createEnv(config());
    env.fake.projectOptions = OPTIONS;
    card(env, 1, "Cancelled earlier", "Ready");
    await env.sync();
    const first = (await env.issues())[0]!;
    await env.updateIssue(first.id, { status: "cancelled" });
    env.fake.setColumn(1, "Deploy");
    await env.sync();
    const again = (await env.issues())[0]!;
    expect(again.status).toBe("todo");
    expect(again.assigneeAgentId).toBe("agent-qa");
  });
});
