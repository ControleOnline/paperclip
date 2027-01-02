import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// paperclip#430: a merged pull request referencing a [Pacote] umbrella gave it
// agent:qa (api-monitor#65, CON-1897). An umbrella has no delivery of its own:
// the merged-PR rule skips it, by title or by native sub-issues.
const config = {
  syncMode: "bidirectional",
  labels: [],
  repositories: [],
  project: { owner: "acme", number: 7, columns: ["Ready", "Working"], autoAddLabelled: true },
  openStatuses: ["Ready"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
};

describe("merged pull request on an umbrella issue (paperclip#430)", () => {
  it("does not label a [Pacote] umbrella or an issue with sub-issues, but still labels a normal issue", async () => {
    const env = await createEnv(config);
    env.fake.addIssue({ number: 1, title: "[Pacote] C3PO", labels: [] });
    env.fake.addIssue({ number: 2, title: "Umbrella without prefix", labels: [] });
    env.fake.addIssue({ number: 3, title: "Child task", labels: [] });
    env.fake.linkSubIssue(3, 2);
    env.fake.addIssue({ number: 4, title: "Normal task", labels: [] });
    env.fake.addIssue({ number: 10, title: "feat: task", body: "Closes #1\nCloses #2\nCloses #4", pullRequest: true, mergedAt: "2026-12-04T11:30:00Z" });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual([]);
    expect(env.fake.byNumber("acme/app", 2).labels).toEqual([]);
    expect(env.fake.postedComments(1)).toHaveLength(0);
    expect(env.fake.postedComments(2)).toHaveLength(0);
    expect(env.fake.byNumber("acme/app", 4).labels).toEqual(["agent:qa"]);
  });
});
