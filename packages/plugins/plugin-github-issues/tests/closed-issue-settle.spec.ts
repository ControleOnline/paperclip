import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";

// agents-brain-community#571: a mirror task left open after its GitHub issue
// closed kept waking its agent for nothing (closure conflict nobody resolved).
const config = { runMode: "symphony_compatible", syncMode: "bidirectional" };

async function importOpen(labels: string[]) {
  const env = await createEnv(config);
  env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug", ...labels] });
  await env.sync();
  const issue = (await env.issues())[0]!;
  // Park it as an idle todo with no live run, as the stuck mirrors were.
  await env.harness.ctx.issues.update(issue.id, { status: "todo", checkoutRunId: null, executionRunId: null } as never, COMPANY);
  return { env, issue };
}

describe("closed GitHub issue settles its task (agents-brain-community#571)", () => {
  it("marks the task done when the issue closes as completed with the production tag", async () => {
    const { env, issue } = await importOpen(["agent:devops:production"]);
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    const after = (await env.issues()).find((i) => i.id === issue.id)!;
    expect(after.status).toBe("done");
    const notes = (await env.comments(issue.id)).map((c) => c.body);
    expect(notes.some((b) => b.includes("is now done"))).toBe(true);
    expect(notes.some((b) => b.includes("in conflict"))).toBe(false);
  });

  it("cancels the task when the issue closes as not planned", async () => {
    const { env, issue } = await importOpen([]);
    env.fake.touch(1, { state: "closed", state_reason: "not_planned" });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("cancelled");
  });

  it("keeps the closure conflict when the issue closes as completed without delivery", async () => {
    const { env, issue } = await importOpen([]);
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("todo");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("in conflict"))).toBe(true);
  });

  it("heals a link already in a closure conflict once the production tag lands", async () => {
    const { env, issue } = await importOpen([]);
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    env.fake.touch(1, { labels: ["paperclip", "bug", "agent:devops:production"] });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
  });

  it("does not reopen or wake a done task for a comment on a closed issue", async () => {
    const { env, issue } = await importOpen(["agent:devops:production"]);
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    env.wake.mockClear();
    env.fake.addComment(1, "someone", "[DevOps] Em produção: v1.2.3");
    env.fake.touch(1, {});
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.status).toBe("done");
    expect(env.wake).not.toHaveBeenCalled();
  });

  it("does not re-route or wake on a label change of a closed issue", async () => {
    const { env, issue } = await importOpen([]);
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    env.wake.mockClear();
    env.fake.touch(1, { labels: ["paperclip", "bug", "agent:qa"] });
    await env.sync();
    expect((await env.issues()).find((i) => i.id === issue.id)!.assigneeAgentId).toBe(issue.assigneeAgentId);
    expect(env.wake).not.toHaveBeenCalled();
  });
});
