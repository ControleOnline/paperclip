import { describe, expect, it } from "vitest";
import { mergedPrRefs } from "../src/merged-pr-refs.js";
import { createEnv } from "./env.js";

// agents-brain-community#696: code merged from an issue without a stage
// label skipped every gate (ui-common#383, ui-ppc#192, api-community#1114).
// A merged pull request that references an open unlabelled issue gives it
// agent:qa, and auto-add takes it to the project in the same sync.
const config = {
  syncMode: "bidirectional",
  labels: [],
  repositories: [],
  project: { owner: "acme", number: 7, columns: ["Ready", "Working"], autoAddLabelled: true },
  openStatuses: ["Ready"],
  routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
};

describe("merged pull request on an unlabelled issue (agents-brain-community#696)", () => {
  it("labels the referenced issue agent:qa, adds it to the project and routes it to QA", async () => {
    const env = await createEnv(config);
    env.fake.addIssue({ number: 1, title: "Direct-session fix", labels: [] });
    env.fake.addIssue({ number: 2, title: "fix: thing", body: "Closes #1", pullRequest: true, mergedAt: "2026-12-04T11:30:00Z" });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual(["agent:qa"]);
    expect(env.fake.postedComments(1)[0]?.body).toContain("acme/app#2");
    expect(env.fake.projectAdds).toHaveLength(1);
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    expect(issues[0]!.assigneeAgentId).toBe("agent-qa");
  });

  it("leaves issues with a stage label, in a human column, closed, or merged long ago", async () => {
    const env = await createEnv(config);
    env.fake.addIssue({ number: 1, title: "Already staged", labels: ["agent:developer"] });
    const blocked = env.fake.addIssue({ number: 3, title: "Blocked", labels: [] });
    env.fake.columns.set(blocked.node_id, "Blocked");
    const review = env.fake.addIssue({ number: 4, title: "In review", labels: [] });
    env.fake.columns.set(review.node_id, "In Review");
    env.fake.addIssue({ number: 5, title: "Closed", labels: [], state: "closed" });
    env.fake.addIssue({ number: 6, title: "Old", labels: [] });
    env.fake.addIssue({ number: 7, title: "Bare mention", labels: [] });
    env.fake.addIssue({ number: 10, title: "fix (#1)", body: "Fixes #3, resolves #4, refs #5 and see #7", pullRequest: true, mergedAt: "2026-12-04T11:40:00Z" });
    env.fake.addIssue({ number: 11, title: "old (#6)", pullRequest: true, mergedAt: "2026-12-01T00:00:00Z" });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual(["agent:developer"]);
    for (const n of [3, 4, 5, 6, 7]) expect(env.fake.byNumber("acme/app", n).labels).toEqual([]);
    expect(env.fake.columns.get(blocked.node_id)).toBe("Blocked");
    expect(env.fake.columns.get(review.node_id)).toBe("In Review");
  });

  it("does nothing when the stage label is turned off", async () => {
    const env = await createEnv({ ...config, project: { ...config.project, mergedPrStageLabel: "" } });
    env.fake.addIssue({ number: 1, title: "Direct-session fix", labels: [] });
    env.fake.addIssue({ number: 2, title: "fix", body: "Closes #1", pullRequest: true, mergedAt: "2026-12-04T11:30:00Z" });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual([]);
    expect(env.fake.searches.some((q) => q.includes("is:pr"))).toBe(false);
  });

  it("parses keyword, cross-repo, URL and squash-suffix references of the owner only", () => {
    const text = "feat: x (#9)\nCloses #1\nfixes: acme/other#2\nResolves https://github.com/acme/web/issues/3\nRefs #1\nCloses evil/repo#4\nsee #5";
    expect(mergedPrRefs(text, "acme/app", "acme")).toEqual([
      { repository: "acme/app", number: 1 },
      { repository: "acme/other", number: 2 },
      { repository: "acme/web", number: 3 },
      { repository: "acme/app", number: 9 },
    ]);
  });
});
