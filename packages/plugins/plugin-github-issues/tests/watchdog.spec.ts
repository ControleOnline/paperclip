import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { PLUGIN_ID } from "../src/manifest.js";
import { parseWatchdog } from "../src/watchdog.js";
import { AGENTS, COMPANY, createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

const BOARD_USER = "user-board";
const ALERT_ORIGIN = `plugin:${PLUGIN_ID}:watchdog`;
const HOUR = 3_600_000;

function watchdog(overrides: Record<string, unknown> = {}) {
  return { watchdog: { alertUserId: BOARD_USER, ...overrides } };
}

async function alerts(env: Awaited<ReturnType<typeof createEnv>>) {
  return (await env.issues()).filter((i) => i.originKind === ALERT_ORIGIN);
}

function seedAgentsRanAt(env: Awaited<ReturnType<typeof createEnv>>, at: Date | null) {
  env.harness.seed({ agents: AGENTS.map((a) => ({ ...a, companyId: COMPANY, lastHeartbeatAt: at }) as never) });
}

function seedTodo(env: Awaited<ReturnType<typeof createEnv>>, id: string, updatedAt: Date, assigneeAgentId: string | null = null) {
  env.harness.seed({
    issues: [{
      id, companyId: COMPANY, identifier: `CON-${id}`, title: `Manual ${id}`, description: null, status: "todo", priority: "medium",
      assigneeAgentId, assigneeUserId: null, originKind: "manual", createdAt: updatedAt, updatedAt,
    } as never],
  });
}

describe("queue watchdog config (#198)", () => {
  it("reads N per instance and falls back to the defaults", () => {
    expect(parseWatchdog(undefined)).toEqual({ enabled: true, staleTodoHours: 4, idleQueueHours: 2, statusDrift: "fix", alertUserId: null });
    expect(parseWatchdog({ staleTodoHours: 8, idleQueueHours: 0, statusDrift: "alert", alertUserId: " u1 " }))
      .toEqual({ enabled: true, staleTodoHours: 8, idleQueueHours: 0, statusDrift: "alert", alertUserId: "u1" });
    expect(parseWatchdog({ staleTodoHours: -1, statusDrift: "bogus" })).toMatchObject({ staleTodoHours: 4, statusDrift: "fix" });
    expect(parseConfig({ watchdog: { idleQueueHours: 6 } }).config.watchdog?.idleQueueHours).toBe(6);
  });
});

describe("queue watchdog alerts (#198)", () => {
  it("opens one inbox alert for todo tasks without assignee and closes it when they are taken", async () => {
    const env = await createEnv(watchdog({ idleQueueHours: 0, statusDrift: "off" }));
    const now = env.clock.now().getTime();
    seedTodo(env, "old", new Date(now - 5 * HOUR));
    seedTodo(env, "fresh", new Date(now - HOUR));
    seedTodo(env, "owned", new Date(now - 9 * HOUR), "agent-dev");

    await env.sync();
    const [alert] = await alerts(env);
    expect(alert).toMatchObject({ assigneeUserId: BOARD_USER, status: "todo", assigneeAgentId: null });
    expect(alert!.title).toContain("todo sem responsável");
    expect(alert!.description).toContain("CON-old");
    expect(alert!.description).not.toContain("CON-fresh");
    expect(alert!.description).not.toContain("CON-owned");

    await env.sync();
    expect(await alerts(env)).toHaveLength(1);

    await env.harness.ctx.issues.update("old", { assigneeAgentId: "agent-dev" }, COMPANY);
    await env.sync();
    const [closed] = await alerts(env);
    expect(closed!.status).toBe("done");

    // The same alert task reopens when the condition comes back.
    seedTodo(env, "again", new Date(env.clock.now().getTime() - 10 * HOUR));
    await env.sync();
    const reopened = await alerts(env);
    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({ id: closed!.id, status: "todo" });
  });

  it("alerts when no agent ran for N hours while the queue is not empty", async () => {
    const env = await createEnv(watchdog({ staleTodoHours: 0, statusDrift: "off", idleQueueHours: 2 }));
    seedAgentsRanAt(env, new Date(env.clock.now().getTime() - 30 * 60_000));
    env.fake.addIssue({ number: 1, title: "Queued", labels: ["paperclip", "bug"] });
    await env.sync();
    expect(await alerts(env)).toHaveLength(0);

    env.clock.advance(3 * HOUR);
    await env.sync();
    const [alert] = await alerts(env);
    expect(alert!.title).toContain("Fila parada");
    expect(alert!.description).toContain("`todo` 1");

    seedAgentsRanAt(env, env.clock.now());
    await env.sync();
    expect((await alerts(env))[0]!.status).toBe("done");
  });

  it("keeps the alert in the health warnings when no board user is set", async () => {
    const env = await createEnv({ watchdog: { staleTodoHours: 0, statusDrift: "off" } });
    env.fake.addIssue({ number: 1, title: "Queued", labels: ["paperclip", "bug"] });
    await env.sync();
    expect(await alerts(env)).toHaveLength(0);
    const { health } = await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY });
    expect(health.warnings.some((w) => w.startsWith("watchdog idle_queue"))).toBe(true);
  });

  it("does nothing when disabled", async () => {
    const env = await createEnv({ watchdog: { enabled: false, alertUserId: BOARD_USER } });
    seedTodo(env, "old", new Date(env.clock.now().getTime() - 50 * HOUR));
    await env.sync();
    expect(await alerts(env)).toHaveLength(0);
  });
});

describe("status drift with GitHub (#198)", () => {
  async function imported(mode: "fix" | "alert") {
    const env = await createEnv({ syncMode: "bidirectional", writeBack: { postBacklink: false, transitions: [{ paperclipStatus: "in_review", addLabels: ["review"] }] }, ...watchdog({ staleTodoHours: 0, idleQueueHours: 0, statusDrift: mode }) });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug"] });
    await env.sync();
    const issue = (await env.issues()).find((i) => i.originKind !== ALERT_ORIGIN)!;
    // The status changes without any event reaching the connector, and the
    // GitHub issue leaves the candidate list, so the poll does not catch it up.
    await env.harness.ctx.issues.update(issue.id, { status: "in_review" }, COMPANY);
    env.fake.byNumber(REPO, 1).labels = ["bug"];
    return { env, issue };
  }

  it("fix: writes the missed status to GitHub and opens no alert", async () => {
    const { env } = await imported("fix");
    await env.sync();
    expect(env.fake.byNumber(REPO, 1).labels).toContain("review");
    expect(await alerts(env)).toHaveLength(0);
  });

  it("alert: lists the divergent task in the board inbox and closes the alert once it agrees", async () => {
    const { env, issue } = await imported("alert");
    await env.sync();
    const [alert] = await alerts(env);
    expect(alert!.title).toContain("Status divergente");
    expect(alert!.description).toContain(`${REPO}#1`);
    expect(alert!.description).toContain("não chegou ao GitHub");
    expect(env.fake.byNumber(REPO, 1).labels).not.toContain("review");

    await env.harness.emit("issue.updated", {}, { entityId: issue.id, entityType: "issue", companyId: COMPANY });
    await env.sync();
    expect((await alerts(env))[0]!.status).toBe("done");
  });

  it("alerts a GitHub issue closed while the task is still open", async () => {
    const env = await createEnv(watchdog({ staleTodoHours: 0, idleQueueHours: 0, statusDrift: "alert" }));
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip", "bug"] });
    await env.sync();
    env.fake.byNumber(REPO, 1).state = "closed";
    await env.sync();
    const task = (await env.issues()).find((i) => i.originKind !== ALERT_ORIGIN)!;
    expect(task.status).not.toBe("done");
    const [alert] = await alerts(env);
    expect(alert!.description).toContain("fechada no GitHub");
  });
});
