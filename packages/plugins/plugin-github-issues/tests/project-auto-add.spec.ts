import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// Project association: a labelled open issue outside the project is added
// to it in Ready and imported in the same sync. Unlabelled issues and
// issues already in Backlog are never touched.
const config = {
  syncMode: "bidirectional",
  labels: [],
  repositories: [],
  project: { owner: "acme", number: 7, columns: ["Ready", "Working"], autoAddLabelled: true },
  openStatuses: ["Ready"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
};

describe("project auto-add for labelled issues", () => {
  it("adds an agent-labelled issue outside the project to Backlog, without importing it (2026-12-24)", async () => {
    const env = await createEnv(config);
    env.fake.addIssue({ number: 1, title: "Labelled", labels: ["agent:developer"] });
    env.fake.addIssue({ number: 2, title: "Unlabelled", labels: [] });
    const backlog = env.fake.addIssue({ number: 3, title: "Backlog", labels: ["agent:developer"] });
    env.fake.columns.set(backlog.node_id, "Backlog");
    await env.sync();
    expect(env.fake.projectAdds).toHaveLength(1);
    // Born in Backlog: the governance promotes it to Ready by block.
    expect(await env.issues()).toHaveLength(0);
    // Backlog issue was not moved.
    expect(env.fake.columns.get(backlog.node_id)).toBe("Backlog");
  });

  it("does nothing when autoAddLabelled is off", async () => {
    const env = await createEnv({
      ...config,
      project: { owner: "acme", number: 7, columns: ["Ready", "Working"], autoAddLabelled: false },
    });
    env.fake.addIssue({ number: 1, title: "Labelled", labels: ["agent:developer"] });
    await env.sync();
    expect(env.fake.projectAdds).toHaveLength(0);
    expect(await env.issues()).toHaveLength(0);
  });
});
