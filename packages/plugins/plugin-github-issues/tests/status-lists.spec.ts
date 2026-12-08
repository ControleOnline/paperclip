import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// Controle Online: a task opens on Ready and reopens on Deploy (#50).
const BOARD = {
  labels: [],
  project: { number: 7 },
  openStatuses: ["Ready"],
  reopenStatuses: ["Deploy"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
};

describe("status lists (#50)", () => {
  it("shows both lists in the panel instead of the category mapping", () => {
    const props = manifest.instanceConfigSchema!.properties as Record<string, { title?: string; type?: string }>;
    expect(props.openStatuses).toMatchObject({ type: "array", title: "Status that open a task" });
    expect(props.reopenStatuses).toMatchObject({ type: "array", title: "Status that reopen a task" });
    expect(props.stateMapping).toBeUndefined();
  });

  it("migrates the legacy stateMapping on load and lets the lists win", () => {
    const legacy = {
      ...baseConfig(),
      stateMapping: [
        { status: "Backlog", category: "backlog" },
        { status: "Ready", category: "active" },
        { status: "Deploy", category: "review" },
        { status: "closed", category: "terminal" },
      ],
    };
    const migrated = parseConfig(legacy);
    expect(migrated.config.openStatuses).toEqual(["ready", "open"]);
    expect(migrated.config.reopenStatuses).toEqual([]);
    expect(migrated.warnings.join(" ")).toContain("stateMapping is deprecated and was migrated");

    const openMapped = parseConfig({ ...legacy, stateMapping: [{ status: "open", category: "backlog" }, { status: "Ready", category: "active" }] });
    expect(openMapped.config.openStatuses).toEqual(["ready"]);

    // A list saved empty from the panel keeps the migration.
    expect(parseConfig({ ...legacy, openStatuses: [], reopenStatuses: [] }).config.openStatuses).toEqual(["ready", "open"]);

    const explicit = parseConfig({ ...legacy, openStatuses: ["Ready"], reopenStatuses: ["Deploy"] });
    expect(explicit.config.openStatuses).toEqual(["ready"]);
    expect(explicit.config.reopenStatuses).toEqual(["deploy"]);
    expect(explicit.warnings.join(" ")).not.toContain("stateMapping");

    expect(parseConfig(baseConfig({ project: { number: 7, columns: ["Ready"] } })).config.openStatuses).toEqual(["ready", "open"]);
    expect(parseConfig(baseConfig()).config.openStatuses).toEqual(["open"]);
  });

  it("creates the task only in an open status: delivery agent, todo, woken", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature" });
    env.fake.setColumn(1, "Backlog");
    await env.sync();
    expect(await env.issues()).toHaveLength(0);

    env.fake.setColumn(1, "Working");
    await env.sync();
    expect(await env.issues()).toHaveLength(0);

    env.fake.setColumn(1, "Deploy");
    await env.sync();
    expect(await env.issues()).toHaveLength(0);

    env.fake.setColumn(1, "Ready");
    await env.sync();
    const [issue] = await env.issues();
    expect(issue).toMatchObject({ title: `[${REPO}#1] Feature`, status: "todo", assigneeAgentId: "agent-dev" });
    expect(env.wake).toHaveBeenCalledWith(issue!.id, COMPANY, expect.objectContaining({ reason: "github_issue_imported" }));
  });

  it("ignores moves to other states and reopens a finished task on a reopen status", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ number: 1, title: "Feature" });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;

    await env.updateIssue(issue.id, { status: "in_progress" });
    env.fake.setColumn(1, "Working");
    await env.sync();
    env.fake.setColumn(1, "Deploy");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_progress");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("moved from"))).toBe(false);

    await env.updateIssue(issue.id, { status: "done" });
    env.fake.setColumn(1, "In Review");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");

    env.wake.mockClear();
    env.fake.setColumn(1, "Deploy");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    expect((await env.comments(issue.id)).some((c) => c.body.includes(`moved from "In Review" to "Deploy". The issue is reopened.`))).toBe(true);
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "github_issue_reopened" }));
  });

  it("activates a waiting task on an open status and hands it to the delivery agent", async () => {
    const env = await createEnv({ ...BOARD, runMode: "symphony_compatible" });
    env.fake.addIssue({ number: 1, title: "Feature" });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "backlog", assigneeAgentId: "agent-paused" });
    env.fake.setColumn(1, "Backlog");
    await env.sync();
    env.wake.mockClear();
    env.fake.setColumn(1, "Ready");
    await env.sync();
    expect((await env.issues())[0]).toMatchObject({ status: "todo", assigneeAgentId: "agent-dev" });
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "github_issue_active" }));
  });

  it("never reopens a task when only the lists change", async () => {
    const env = await createEnv({ ...BOARD, reopenStatuses: [] });
    env.fake.addIssue({ number: 1, title: "Feature" });
    env.fake.setColumn(1, "Ready");
    await env.sync();
    const issue = (await env.issues())[0]!;
    await env.updateIssue(issue.id, { status: "done" });
    env.fake.setColumn(1, "Deploy");
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");

    env.harness.setConfig(baseConfig(BOARD));
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");
  });
});
