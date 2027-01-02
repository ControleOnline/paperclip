import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// paperclip#448: cards of a governance repository are admitted by the
// repository rule (-> CTO). paperclip#306 and #335 ([Pacote] trackers) got the
// assignment and then the Working column, but no stage label: label routing
// could not see them and column and label drifted apart. The admission now
// writes the owner's stage label together with the assignment.
const GOV = "acme/gov";
const CTO = [{ id: "agent-cto", name: "CTO", urlKey: "cto", role: "cto", status: "idle" }];

async function board() {
  return createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    repositories: ["app", "gov"],
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: ["Ready", "Working", "In Review", "Deploy"] },
    routing: {
      triageAgentId: "agent-triage",
      deliveryAgent: "Developer",
      rules: [{ kind: "repository", match: GOV, agentId: "agent-cto" }],
    },
    writeBack: {
      postBacklink: false, projectStatus: true, allowPaperclipClosure: false,
      transitions: [{ paperclipStatus: "in_progress", column: "Working" }],
    },
  }, CTO);
}

const count = (labels: string[], label: string) => labels.filter((l) => l === label).length;

describe("repository admission writes the stage label (#448)", () => {
  it("labels a governance card admitted by the repository rule with the owner's stage label", async () => {
    const env = await board();
    const gh = env.fake.addIssue({ number: 1, title: "Governance fix", labels: [], repo: GOV });
    env.fake.setColumn(1, "Ready", GOV);
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-cto");
    expect(count(gh.labels, "agent:cto")).toBe(1);
    // The next passes see the label route to the same agent: nothing changes.
    env.clock.advance(3_600_000);
    await env.sync();
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-cto");
    expect(count(gh.labels, "agent:cto")).toBe(1);
    expect(await env.issues()).toHaveLength(1);
  });

  it("does not add a second stage label to a card that already has one", async () => {
    const env = await board();
    const qa = env.fake.addIssue({ number: 2, title: "Governance in QA", labels: ["agent:developer:done", "agent:qa"], repo: GOV });
    env.fake.setColumn(2, "Ready", GOV);
    const rework = env.fake.addIssue({ number: 3, title: "Governance rework", labels: ["agent:developer", "agent:qa:rejected"], repo: GOV });
    env.fake.setColumn(3, "Ready", GOV);
    await env.sync();
    const issues = await env.issues();
    expect(issues.find((i) => i.title.includes("in QA"))!.assigneeAgentId).toBe("agent-qa");
    // agent:developer in a repository owned by the CTO routes by the repository rule.
    expect(issues.find((i) => i.title.includes("rework"))!.assigneeAgentId).toBe("agent-cto");
    expect(qa.labels).toEqual(["agent:developer:done", "agent:qa"]);
    expect(rework.labels).toEqual(["agent:developer", "agent:qa:rejected"]);
  });

  it("labels the package tracker that is admitted, not its sub-issues", async () => {
    const env = await board();
    const parent = env.fake.addIssue({ number: 10, title: "[Pacote] Paperclip: quota", labels: [], repo: GOV });
    const child = env.fake.addIssue({ number: 11, title: "Quota child", labels: [], repo: GOV });
    env.fake.linkSubIssue(11, 10, GOV, GOV);
    env.fake.setColumn(10, "Ready", GOV);
    await env.sync();
    const issues = await env.issues();
    expect(issues.find((i) => i.title.includes("[Pacote]"))!.assigneeAgentId).toBe("agent-cto");
    expect(count(parent.labels, "agent:cto")).toBe(1);
    expect(child.labels).toEqual([]);
  });
});
