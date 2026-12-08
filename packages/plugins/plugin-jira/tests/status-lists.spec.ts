import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { STATUSES, type FakeStatus } from "./fake-jira.js";
import { COMPANY, baseConfig, createEnv } from "./env.js";

const DEPLOY: FakeStatus = { id: "10020", name: "Deploy", categoryKey: "indeterminate" };
// Open on "Selected for Development" (by ID) and reopen on Deploy (by name) (#50).
const BOARD = { stateMapping: undefined, openStatuses: ["10007"], reopenStatuses: ["Deploy"] };

describe("status lists (#50)", () => {
  it("shows both lists in the panel instead of the category mapping", () => {
    const props = manifest.instanceConfigSchema!.properties as Record<string, { title?: string; type?: string }>;
    expect(props.openStatuses).toMatchObject({ type: "array", title: "Status that open a task" });
    expect(props.reopenStatuses).toMatchObject({ type: "array", title: "Status that reopen a task" });
    expect(props.stateMapping).toBeUndefined();
  });

  it("migrates the legacy stateMapping on load and lets the lists win", () => {
    const migrated = parseConfig(baseConfig());
    expect(migrated.config.openStatuses).toEqual(["10007", "review"]);
    expect(migrated.config.reopenStatuses).toEqual([]);
    expect(migrated.warnings.join(" ")).toContain("stateMapping is deprecated and was migrated");
    expect(parseConfig(baseConfig({ openStatuses: [] })).config.openStatuses).toEqual(["10007", "review"]);

    const explicit = parseConfig(baseConfig({ openStatuses: ["Pronto"], reopenStatuses: ["Deploy", "10020"] }));
    expect(explicit.config.openStatuses).toEqual(["pronto"]);
    expect(explicit.config.reopenStatuses).toEqual(["deploy", "10020"]);
    expect(explicit.warnings.join(" ")).not.toContain("stateMapping");

    const empty = parseConfig(baseConfig({ stateMapping: undefined }));
    expect(empty.config.openStatuses).toEqual([]);
    expect(empty.warnings.join(" ")).toContain("In Progress category open a task");
  });

  it("creates the task only in an open status: delivery agent, todo, woken", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", status: STATUSES.backlog });
    await env.sync();
    env.fake.setStatus("10001", STATUSES.inProgress);
    await env.sync();
    env.fake.setStatus("10001", DEPLOY);
    await env.sync();
    expect(await env.issues()).toHaveLength(0);

    env.fake.setStatus("10001", STATUSES.selected);
    await env.sync();
    const [issue] = await env.issues();
    expect(issue).toMatchObject({ status: "todo", assigneeAgentId: "agent-dev" });
    expect(env.wake).toHaveBeenCalledWith(issue!.id, COMPANY, expect.objectContaining({ reason: "jira_task_imported" }));
  });

  it("ignores other statuses and reopens a finished task on a reopen status", async () => {
    const env = await createEnv(BOARD);
    env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Task", status: STATUSES.selected });
    await env.sync();
    const issue = (await env.issues())[0]!;

    await env.updateIssue(issue.id, { status: "in_progress" });
    env.fake.setStatus("10001", STATUSES.inProgress);
    await env.sync();
    env.fake.setStatus("10001", DEPLOY);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("in_progress");
    expect((await env.comments(issue.id)).some((c) => c.body.includes("moved from"))).toBe(false);

    await env.updateIssue(issue.id, { status: "done" });
    env.fake.setStatus("10001", STATUSES.testing);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("done");

    env.wake.mockClear();
    env.fake.setStatus("10001", DEPLOY);
    await env.sync();
    expect((await env.issues())[0]!.status).toBe("todo");
    expect((await env.comments(issue.id)).some((c) => c.body.includes(`moved from "Testing" to "Deploy". The issue is reopened.`))).toBe(true);
    expect(env.wake).toHaveBeenCalledWith(issue.id, COMPANY, expect.objectContaining({ reason: "jira_task_reopened" }));
  });
});
