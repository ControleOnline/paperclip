import { describe, expect, it } from "vitest";
import { needsManagerMark } from "../src/manager-closure.js";
import { createEnv } from "./env.js";

// paperclip#162 (agents-brain-community#369, #407): a closed delivery in
// production and documented gets agent:manager, with no wake; a weekly
// routine wakes the Manager once to close the batch.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy", "Done"];
const OPTIONS = ["Backlog", "Ready", "Working", "In Review", "Deploy", "Blocked", "Done"].map((name) => ({ id: `opt-${name.toLowerCase().replace(/ /g, "-")}`, name }));
const DONE = ["agent:devops:production", "agent:technical-documenter:done"];

async function setup(overrides: Record<string, unknown> = {}) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
    writeBack: { postBacklink: false, projectStatus: true, allowPaperclipClosure: false, transitions: [] },
    ...overrides,
  });
  env.fake.projectOptions = OPTIONS;
  return env;
}

function labels(env: Awaited<ReturnType<typeof setup>>, number: number): string[] {
  return env.fake.byNumber("acme/app", number).labels;
}

describe("paperclip#162 agent:manager mark for the weekly closure batch", () => {
  it("marks a closed production+documented issue once, with no wake", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 1, title: "Delivered", labels: [...DONE], state: "closed" });
    env.fake.setColumn(1, "Done");
    await env.sync();
    expect(labels(env, 1)).toContain("agent:manager");
    expect(env.wake).not.toHaveBeenCalled();
    await env.sync();
    await env.sync();
    expect(labels(env, 1).filter((l) => l === "agent:manager")).toHaveLength(1);
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("marks an issue documented after the first pass (incremental window)", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 2, title: "Published", labels: ["agent:devops:production"], state: "closed" });
    await env.sync();
    expect(labels(env, 2)).not.toContain("agent:manager");
    env.fake.touch(2, { labels: [...DONE] });
    await env.sync();
    expect(labels(env, 2)).toContain("agent:manager");
  });

  it("never re-marks after the Manager finished or suggested an improvement (no loop)", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 3, title: "Finished", labels: [...DONE, "agent:manager:finished"], state: "closed" });
    env.fake.addIssue({ number: 4, title: "Suggested", labels: [...DONE, "agent:manager:improvement-suggested"], state: "closed" });
    await env.sync();
    expect(labels(env, 3)).not.toContain("agent:manager");
    expect(labels(env, 4)).not.toContain("agent:manager");
  });

  it("leaves Backlog and Blocked cards and open issues untouched", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 5, title: "Open parent", labels: [...DONE] });
    env.fake.setColumn(5, "Blocked");
    env.fake.addIssue({ number: 6, title: "Backlog", labels: [...DONE] });
    env.fake.setColumn(6, "Backlog");
    await env.sync();
    expect(labels(env, 5)).not.toContain("agent:manager");
    expect(labels(env, 6)).not.toContain("agent:manager");
    expect(env.fake.byNumber("acme/app", 5).state).toBe("open");
  });

  it("an open card in Done with agent:manager is not handed to the Manager (no wake)", async () => {
    const env = await setup();
    env.fake.addIssue({ number: 7, title: "Task", labels: ["agent:qa"] });
    env.fake.setColumn(7, "Working");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_review", assigneeAgentId: "agent-dev", executionRunId: null, checkoutRunId: null });
    env.wake.mockClear();
    env.fake.setColumn(7, "Done");
    env.fake.touch(7, { labels: [...DONE, "agent:manager"] });
    await env.sync();
    await env.sync();
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.assigneeAgentId).toBe("agent-dev");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("is off when outbound is not allowed", async () => {
    const env = await setup({ syncMode: "import_only" });
    env.fake.addIssue({ number: 8, title: "Delivered", labels: [...DONE], state: "closed" });
    await env.sync();
    expect(labels(env, 8)).not.toContain("agent:manager");
  });
});

describe("paperclip#162 needsManagerMark", () => {
  const base = { state: "closed", labels: DONE.map((name) => ({ name })) };
  it("true only for a closed, production, documented issue with no Manager label", () => {
    expect(needsManagerMark(base)).toBe(true);
    expect(needsManagerMark({ ...base, labels: ["Agent:DevOps:Production", "agent:technical-documenter:done"] })).toBe(true);
    expect(needsManagerMark({ ...base, state: "open" })).toBe(false);
    expect(needsManagerMark({ ...base, labels: [{ name: "agent:devops:production" }] })).toBe(false);
    expect(needsManagerMark({ ...base, labels: [...base.labels, { name: "agent:manager" }] })).toBe(false);
    expect(needsManagerMark({ ...base, labels: [...base.labels, { name: "agent:manager:finished" }] })).toBe(false);
    expect(needsManagerMark({ ...base, labels: [...base.labels, { name: "agent:manager:improvement-suggested" }] })).toBe(false);
    expect(needsManagerMark({ ...base, pull_request: {} } as never)).toBe(false);
  });
});
