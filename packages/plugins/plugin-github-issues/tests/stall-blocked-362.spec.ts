import { afterEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/plugin-sdk";
import { applyDecision, BOARD_COLUMNS, checkInvariants, decideBoard, occupancy } from "../src/board-machine.js";
import { activityFingerprint, advanceActivityClock, lastRealCommentAt } from "../src/board-shadow.js";
import { parseConfig } from "../src/config.js";
import type { ExternalTask } from "../src/types.js";
import { action, at, board, cfg, find, GATES, item, NA, NOW, task } from "./board-machine-fixtures.js";
import { COMPANY, createEnv } from "./env.js";
import { REPO, SERVICE_LOGIN } from "./fake-github.js";

// paperclip#362 (owner's order, 25/12): a task in in_progress, in_review or
// blocked with no real activity for more than 2 h goes to Blocked on GitHub and
// in Paperclip, with the reason on both sides, and frees its slot; any role. A
// card that only waits for the DevOps RC holds no Working slot. This one
// automatic move into Blocked overrides R10 (R19).
const { working, ready, blocked } = BOARD_COLUMNS;
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString();

describe("R19: task parada vai para Impedimento e libera a vaga (paperclip#362)", () => {
  it("in_progress with no activity for more than 2 h goes to Blocked and the next Ready card is admitted", () => {
    const c = cfg({ maxWorking: 1 });
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", lastActivityAt: hoursAgo(3) }) }),
      item(2, { column: ready, labels: [NA] }),
    ]);
    const decision = decideBoard(state, c);
    const t1 = at(decision, 1);
    expect(t1.name).toBe("stalledToBlocked");
    expect(action(t1, "moveColumn")).toMatchObject({ from: working, to: blocked, ruleId: "R19-stalled-task-to-blocked" });
    expect(at(decision, 2).name).toBe("admit");
    const after = applyDecision(state, decision);
    expect(find(after, 1).column).toBe(blocked);
    // R10 (owner's order over it) and R05 are not broken by the move.
    expect(checkInvariants(state, after, c).filter((v) => v.ruleId.startsWith("R10") || v.ruleId.startsWith("R05"))).toEqual([]);
  });

  it("does the same for in_review and blocked, and for CTO and DevOps tasks", () => {
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_review", lastActivityAt: hoursAgo(3) }) }),
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ status: "blocked", lastActivityAt: hoursAgo(3) }) }),
      item(3, { column: working, labels: ["agent:cto"], task: task({ status: "in_progress", assigneeRole: "cto", lastActivityAt: hoursAgo(3) }) }),
      item(4, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", assigneeRole: "devops", lastActivityAt: hoursAgo(3) }) }),
      item(5, { column: ready, labels: ["agent:developer", NA], task: task({ status: "in_progress", lastActivityAt: hoursAgo(3) }) }),
    ]);
    const decision = decideBoard(state, cfg());
    for (const n of [1, 2, 3, 4, 5]) expect(at(decision, n).name).toBe("stalledToBlocked");
  });

  it("leaves a task with a live run, recent activity, unknown activity, a future monitor or the check off", () => {
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true, lastActivityAt: hoursAgo(5) }) }),
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", lastActivityAt: hoursAgo(1) }) }),
      item(3, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress" }) }),
      item(4, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_review", lastActivityAt: hoursAgo(5), monitorAt: new Date(Date.parse(NOW) + 3_600_000).toISOString() }) }),
      item(5, { column: working, labels: ["agent:developer", NA], task: task({ status: "todo", lastActivityAt: hoursAgo(5) }) }),
    ]);
    const decision = decideBoard(state, cfg());
    for (const n of [1, 2, 3, 4, 5]) expect(at(decision, n).name).not.toBe("stalledToBlocked");
    const off = decideBoard(board([item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", lastActivityAt: hoursAgo(5) }) })]), cfg({ stallMinutes: 0 }));
    expect(at(off, 1).name).not.toBe("stalledToBlocked");
    expect(at(decideBoard(state, cfg({ stallMinutes: 30 })), 2).name).toBe("stalledToBlocked");
  });

  it("an issue waiting only for the RC (gates accepted, DevOps) holds no Working slot and is not stalled", () => {
    const c = cfg({ maxWorking: 1 });
    const state = board([
      item(1, { column: working, labels: ["agent:devops", ...GATES], task: task({ status: "in_progress", assigneeRole: "devops", lastActivityAt: hoursAgo(5) }) }),
      item(2, { column: ready, labels: [NA] }),
    ]);
    expect(occupancy(state, c)).toBe(0);
    const decision = decideBoard(state, c);
    expect(at(decision, 1).name).not.toBe("stalledToBlocked");
    expect(at(decision, 2).name).toBe("admit");
  });
});

describe("activity clock: the plugin's own writes do not reset it (paperclip#362)", () => {
  const issue = (patch: Partial<Issue> = {}) => ({
    id: "i-1", status: "in_progress", assigneeAgentId: "agent-dev", assigneeUserId: null, executionRunId: null, checkoutRunId: null,
    description: "a", updatedAt: new Date("2026-12-27T10:00:00.000Z"), lastActivityAt: new Date("2026-12-27T10:00:00.000Z"), ...patch,
  }) as unknown as Issue;
  const ext = (labels: string[]) => ({ labels }) as unknown as ExternalTask;

  it("keeps the clock through a plugin write and moves it on a real change", () => {
    const first = advanceActivityClock(undefined, issue(), activityFingerprint(issue(), ext(["agent:developer"]), null), NOW);
    expect(first.at).toBe("2026-12-27T10:00:00.000Z");
    // Plugin write: reassignment, description, updatedAt / lastActivityAt bumped.
    const written = issue({ assigneeAgentId: "agent-qa", description: "b", updatedAt: new Date(NOW), lastActivityAt: new Date(NOW) });
    const later = "2026-12-27T16:00:00.000Z";
    expect(advanceActivityClock(first, written, activityFingerprint(written, ext(["agent:developer"]), null), later)).toBe(first);
    // A label change, a status change or a run is real activity.
    expect(advanceActivityClock(first, written, activityFingerprint(written, ext(["agent:developer", "agent:developer:done"]), null), later).at).toBe(later);
    expect(advanceActivityClock(first, issue({ status: "blocked" }), activityFingerprint(issue({ status: "blocked" }), ext(["agent:developer"]), null), later).at).toBe(later);
    expect(advanceActivityClock(first, issue({ executionRunId: "run-1" }), activityFingerprint(issue({ executionRunId: "run-1" }), ext(["agent:developer"]), null), later).at).toBe(later);
  });

  it("counts Paperclip comments by an agent or a person, never the plugin's own", () => {
    expect(lastRealCommentAt([
      { authorAgentId: null, authorUserId: null, createdAt: "2026-12-27T14:00:00.000Z" },
      { authorAgentId: "agent-dev", authorUserId: null, createdAt: "2026-12-27T12:00:00.000Z" },
      { authorAgentId: null, authorUserId: "user-1", createdAt: "2026-12-27T11:00:00.000Z" },
    ])).toBe("2026-12-27T12:00:00.000Z");
    expect(lastRealCommentAt([{ authorAgentId: null, authorUserId: null, createdAt: NOW }])).toBeNull();
  });

  it("stallMinutes is plugin configuration, 120 by default", () => {
    const base = { enabled: true, authMode: "token", token: { type: "secret_ref", secretId: "s" }, owner: "ControleOnline", routing: { triageAgentId: "agent-triage", rules: [] } };
    expect(parseConfig(base).config.stallMinutes).toBe(120);
    expect(parseConfig({ ...base, stallMinutes: 45 }).config.stallMinutes).toBe(45);
    expect(parseConfig({ ...base, stallMinutes: 0 }).config.stallMinutes).toBe(0);
  });
});

describe("stalled task sweep on the board (paperclip#362)", () => {
  const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];
  afterEach(() => {
    vi.useRealTimers();
  });

  async function stalledInWorking(touch?: (env: Awaited<ReturnType<typeof createEnv>>, issueId: string) => Promise<void>) {
    const env = await createEnv({
      syncMode: "bidirectional",
      labels: [],
      runMode: "symphony_compatible",
      openStatuses: ["Ready", "Working"],
      project: { number: 7, columns: COLUMNS },
      routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
      writeBack: { postBacklink: false, projectStatus: true, allowPaperclipClosure: false, transitions: [{ paperclipStatus: "in_progress", column: "Working" }] },
    });
    env.fake.projectOptions = [...COLUMNS, "Done", "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
    env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:developer"] });
    env.fake.setColumn(1, "Working");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "in_progress", executionRunId: null, checkoutRunId: null });
    await env.sync();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    if (touch) await touch(env, issue.id);
    await env.sync();
    return { env, issueId: issue.id, item: `item-${env.fake.byNumber(REPO, 1).node_id}` };
  }

  it("moves the card to Blocked, blocks the task and writes the reason on both sides", async () => {
    const { env, issueId, item } = await stalledInWorking();
    expect(env.fake.columnMoves).toContainEqual({ itemId: item, optionId: "opt-Blocked" });
    const updated = (await env.issues()).find((i) => i.id === issueId)!;
    expect(updated.status).toBe("blocked");
    expect((await env.comments(issueId)).some((c) => c.body.includes("paperclip#362"))).toBe(true);
    expect(env.fake.comments.some((c) => c.login === SERVICE_LOGIN && c.body.includes("paperclip#362"))).toBe(true);
  });

  it("leaves a task an agent commented on within the window", async () => {
    const { env, item } = await stalledInWorking(async (e, id) => {
      await e.harness.ctx.issues.createComment(id, "still working", COMPANY, { authorAgentId: "agent-dev" } as never);
    });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Blocked" });
  });

  it("leaves a task with a live run", async () => {
    const { env, item } = await stalledInWorking(async (e, id) => {
      await e.harness.ctx.issues.update(id, { executionRunId: "run-1" } as never, COMPANY);
    });
    expect(env.fake.columnMoves).not.toContainEqual({ itemId: item, optionId: "opt-Blocked" });
  });
});
