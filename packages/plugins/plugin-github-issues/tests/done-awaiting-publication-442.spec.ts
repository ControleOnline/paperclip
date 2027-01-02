import { describe, expect, it } from "vitest";
import { COMPANY, createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// paperclip#442: DevOps marks the task done before it labels rc/* and
// agent:devops:production (TeamPass#3: done at 12:37:59Z, labels at 12:38:13Z).
// With no machine opinion the configured done -> Done moved the card
// Working -> Done, skipping In Review. A product repository with every gate
// accepted and no production yet waits in In Review; governance publishes
// directly (agents-brain-community#592).
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];
const GATES = ["agent:developer:done", "agent:qa:accepted", "agent:security:accepted", "agent:design-ux:accepted"];

const DEVOPS = { id: "agent-devops", name: "DevOps", urlKey: "devops", role: "devops", status: "idle" };

async function finished(labels: string[], governance: string[] = [], extraAgents: typeof DEVOPS[] = []) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: COLUMNS,
    project: { number: 7, columns: COLUMNS },
    // No machine opinion: the path TeamPass#3 took.
    boardMachine: { mode: "shadow" },
    backlogPromotion: { firstRepositories: governance },
    writeBack: {
      postBacklink: false, projectStatus: true, allowPaperclipClosure: true,
      transitions: [{ paperclipStatus: "in_progress", column: "Working" }, { paperclipStatus: "done", column: "Done" }],
    },
  }, extraAgents);
  env.fake.projectOptions = [...COLUMNS, "Done", "Backlog", "Blocked"].map((name) => ({ id: `opt-${name}`, name }));
  env.fake.addIssue({ number: 1, title: "Task", labels });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "done" });
  const warnings = async () => (await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY })).health.warnings;
  return { env, item: `item-${env.fake.byNumber(REPO, 1).node_id}`, warnings };
}

describe("done before rc/production waits in In Review (#442)", () => {
  it("product repository: gates complete, no production -> In Review, issue stays open", async () => {
    const { env, item, warnings } = await finished([...GATES, "agent:devops"]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-In Review" });
    expect(env.fake.byNumber(REPO, 1).state).toBe("open");
    expect((await warnings()).join(" ")).not.toContain("done_without_in_review");
  });

  it("governance repository publishes directly: Done, no warning", async () => {
    const { env, item, warnings } = await finished([...GATES, "agent:devops"], [REPO]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-Done" });
    expect((await warnings()).join(" ")).not.toContain("done_without_in_review");
  });

  it("gates incomplete keeps the configured move (no homologation to wait for)", async () => {
    const { env, item } = await finished(["agent:qa:accepted"]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-Done" });
  });

  it("product card published straight from Working -> Done is flagged done_without_in_review", async () => {
    // With rc/* and every gate accepted the release hold routes the task to
    // DevOps, so the DevOps agent must exist for the import to find an owner.
    const { env, item, warnings } = await finished([...GATES, "agent:devops", "rc/1.0.0-rc.1", "agent:devops:production"], [], [DEVOPS]);
    expect(env.fake.columnMoves.at(-1)).toEqual({ itemId: item, optionId: "opt-Done" });
    expect((await warnings()).join(" ")).toContain("done_without_in_review: acme/app#1");
  });
});
