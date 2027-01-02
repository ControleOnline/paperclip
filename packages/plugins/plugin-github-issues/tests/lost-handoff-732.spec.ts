import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// agents-brain-community#732: a stage-label swap followed by the agent's own
// release left the task todo with no owner and nothing re-routed it.
// - api-monitor#65 / CON-1897: QA rejected a governance issue; agent:developer
//   routes to the repository owner (repository rule), a route the ownerless
//   sweep (#686) did not cover.
// - api-platform-integration#604 / CON-1894: DevOps moved the card to In Review
//   and released; the task stayed todo with no owner instead of in_review.
const GOV = "acme/gov";
const COLUMNS = ["Ready", "Working", "In Review", "Deploy"];

async function board() {
  return createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    repositories: ["app", "gov"],
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: {
      triageAgentId: "agent-triage",
      deliveryAgent: "Developer",
      rules: [{ kind: "repository", match: GOV, agentId: "agent-triage" }],
    },
    writeBack: {
      postBacklink: false, projectStatus: true, allowPaperclipClosure: false,
      transitions: [{ paperclipStatus: "in_progress", column: "Working" }],
    },
  });
}

async function released(options: { labels: string[]; repo?: string; column: string; user?: boolean }) {
  const env = await board();
  env.fake.addIssue({ number: 1, title: "Task", labels: options.labels, repo: options.repo });
  env.fake.setColumn(1, "Working", options.repo);
  await env.sync();
  const issue = (await env.issues())[0]!;
  const owner = issue.assigneeAgentId;
  env.fake.setColumn(1, options.column, options.repo);
  env.fake.touch(1, {}, options.repo);
  await env.sync();
  await env.updateIssue(issue.id, {
    status: "todo", assigneeAgentId: null, assigneeUserId: options.user ? "user-1" : null,
    executionRunId: null, checkoutRunId: null,
  });
  await env.sync();
  await env.sync();
  return { owner, after: (await env.issues())[0]! };
}

describe("a released task is not left without an owner (#732)", () => {
  it("hands an ownerless governance rejection in Working back to the repository owner", async () => {
    const { after } = await released({
      labels: ["agent:developer", "agent:developer:done", "agent:qa:rejected"], repo: GOV, column: "Working",
    });
    expect(after.assigneeAgentId).toBe("agent-triage");
    expect(after.status).toBe("todo");
  });

  it("parks an ownerless task on an In Review card as in_review, with no owner and no wake", async () => {
    const { after } = await released({ labels: ["agent:developer:done", "agent:qa:accepted"], column: "In Review" });
    expect(after.status).toBe("in_review");
    expect(after.assigneeAgentId).toBeNull();
  });

  it("leaves a task a person owns on an In Review card", async () => {
    const { after } = await released({ labels: ["agent:developer:done"], column: "In Review", user: true });
    expect(after.status).toBe("todo");
    expect(after.assigneeUserId).toBe("user-1");
  });
});
