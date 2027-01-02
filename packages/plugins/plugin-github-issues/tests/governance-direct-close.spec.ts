import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";

// agents-brain-community#672: the governance repository publishes directly, so
// its issues never get agent:devops:production. A task left in_review/blocked
// after its issue closed as completed stayed in a closure conflict forever
// (CON-1648). Closed as completed there is delivered; other repositories keep
// the paperclip#285 gate.
const config = { runMode: "symphony_compatible", syncMode: "bidirectional" };

async function parked(status: string, governance: string) {
  const env = await createEnv({ ...config, governance: { repository: governance, path: "board.json" } });
  env.fake.addIssue({ number: 1, title: "Rule", labels: ["paperclip", "bug"] });
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.harness.ctx.issues.update(issue.id, { status, checkoutRunId: null, executionRunId: null } as never, COMPANY);
  return { env, issue };
}

const statusOf = async (env: Awaited<ReturnType<typeof createEnv>>, id: string) => (await env.issues()).find((i) => i.id === id)!.status;

describe("governance repository closes its task on a completed close (agents-brain-community#672)", () => {
  for (const status of ["in_review", "blocked"]) {
    it(`marks a ${status} task done when its governance issue closes as completed`, async () => {
      const { env, issue } = await parked(status, "app");
      env.fake.touch(1, { state: "closed", state_reason: "completed" });
      await env.sync();
      expect(await statusOf(env, issue.id)).toBe("done");
      const notes = (await env.comments(issue.id)).map((c) => c.body);
      expect(notes.some((b) => b.includes("direct publication"))).toBe(true);
      expect(notes.some((b) => b.includes("in conflict"))).toBe(false);
    });
  }

  it("keeps the closure conflict outside the governance repository", async () => {
    const { env, issue } = await parked("in_review", "governance");
    env.fake.touch(1, { state: "closed", state_reason: "completed" });
    await env.sync();
    expect(await statusOf(env, issue.id)).toBe("in_review");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("in conflict"))).toBe(true);
  });

  it("still cancels a governance task closed as not planned", async () => {
    const { env, issue } = await parked("blocked", "app");
    env.fake.touch(1, { state: "closed", state_reason: "not_planned" });
    await env.sync();
    expect(await statusOf(env, issue.id)).toBe("cancelled");
  });
});
