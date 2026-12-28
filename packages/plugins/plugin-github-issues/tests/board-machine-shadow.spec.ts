import { describe, expect, it, vi } from "vitest";
import { createEnv } from "./env.js";

// paperclip#348 shadow mode: after a scheduled sync the plugin runs the pure
// board decision on the same read and only logs it. It never applies anything
// and it can never break the sync.
const COLUMNS = ["Backlog", "Ready", "Working", "In Review", "Deploy", "Blocked", "Done"];

async function boardEnv() {
  const env = await createEnv({
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
    admission: { maxWorking: 5 },
  });
  env.fake.projectOptions = COLUMNS.map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Ready task", labels: [] });
  env.fake.setColumn(1, "Ready");
  env.fake.addIssue({ number: 2, title: "Backlog task", labels: [] });
  env.fake.setColumn(2, "Backlog");
  return env;
}

describe("board-machine shadow mode in the sync (paperclip#348)", () => {
  it("logs the machine's decision and divergences after the pass", async () => {
    const env = await boardEnv();
    await env.sync();
    const shadow = env.harness.logs.filter((l) => l.message === "[plugin] board-machine shadow");
    expect(shadow).toHaveLength(1);
    expect(shadow[0]!.meta).toMatchObject({ items: 2, maxWorking: 5 });
    expect(shadow[0]!.meta).toHaveProperty("divergences");
    expect(shadow[0]!.meta).toHaveProperty("violations");
    // The plugin's own behavior is unchanged: the Ready task was imported, the Backlog one was not.
    expect(await env.issues()).toHaveLength(1);
  });

  it("a failing shadow read never breaks the sync", async () => {
    const env = await boardEnv();
    const issues = env.harness.ctx.issues;
    const original = issues.list.bind(issues);
    vi.spyOn(issues, "list").mockImplementation(async (input) => {
      // Listing every connector task (backfill, watchdog, shadow) fails; the
      // per-issue dedupe lookup (originId) still works, so the import goes on.
      const query = input as { originKind?: string; originId?: string };
      if (query.originKind && !query.originId) throw new Error("shadow read boom");
      return original(input);
    });
    await env.sync();
    expect(env.harness.logs.some((l) => l.message === "[plugin] board-machine shadow read failed")).toBe(true);
    expect(env.harness.logs.some((l) => l.message === "[plugin] board-machine shadow")).toBe(false);
    expect((await original({ companyId: "co-1" })).length).toBe(1);
  });
});
