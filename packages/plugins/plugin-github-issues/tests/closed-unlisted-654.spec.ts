import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";

// agents-brain-community#654: with a project the poll lists open issues only,
// so a closed issue reached its task through the reconcile window alone (a
// few links a pass over every link): published tasks stayed todo/in_review
// with DevOps for hours. The poll now reads back, in the same pass, an open
// task whose linked issue the open listing no longer returns.
const COLUMNS = ["Ready", "Working", "In Review", "Deploy HLG", "Deploy", "Backlog", "Blocked", "Done"];
const PRODUCTION = ["agent:devops:done", "agent:devops:production"];

async function importMany(count: number) {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    syncMode: "bidirectional",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    // One link a pass: the reconcile window alone cannot reach every close.
    reconcileBatchSize: 1,
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  for (let n = 1; n <= count; n += 1) {
    env.fake.addIssue({ number: n, title: `Task ${n}`, labels: ["bug"] });
    env.fake.setColumn(n, "Working");
  }
  await env.sync();
  const issues = await env.issues();
  expect(issues).toHaveLength(count);
  for (const issue of issues) {
    await env.harness.ctx.issues.update(issue.id, { status: "in_review", checkoutRunId: null, executionRunId: null } as never, COMPANY);
  }
  return { env, issues };
}

const byTitle = async (env: Awaited<ReturnType<typeof createEnv>>, title: string) =>
  (await env.issues()).find((i) => i.title.endsWith(title))!;

describe("closed issue settles its task on the next project poll (agents-brain-community#654)", () => {
  it("closes every published task in one pass, beyond the reconcile window", async () => {
    const { env } = await importMany(5);
    for (const n of [2, 4]) {
      env.fake.setColumn(n, "Done");
      env.fake.touch(n, { state: "closed", state_reason: "completed", labels: ["bug", ...PRODUCTION] });
    }
    await env.sync();
    expect((await byTitle(env, "Task 2")).status).toBe("done");
    expect((await byTitle(env, "Task 4")).status).toBe("done");
    for (const n of [1, 3, 5]) expect((await byTitle(env, `Task ${n}`)).status).toBe("in_review");
  });

  it("cancels a task whose issue closed as not planned in the same pass", async () => {
    const { env } = await importMany(4);
    env.fake.touch(3, { state: "closed", state_reason: "not_planned" });
    await env.sync();
    expect((await byTitle(env, "Task 3")).status).toBe("cancelled");
  });

  it("keeps the #571 gate: closed as completed without production stays open", async () => {
    const { env } = await importMany(4);
    env.fake.touch(2, { state: "closed", state_reason: "completed" });
    await env.sync();
    expect((await byTitle(env, "Task 2")).status).toBe("in_review");
  });
});
