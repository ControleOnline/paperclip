import { describe, expect, it } from "vitest";
import { GitHubClient, GitHubError } from "../src/github-client.js";
import { API } from "./fake-github.js";
import { COMPANY, createEnv } from "./env.js";

// #266: every sync round failed on (1) the 301 of a renamed repository
// (agents-mcp -> agents-brain-community) and (2) the host refusing to change
// the reviewer of an issue whose review is running.

type Health = { health: { lastError: { message: string } | null; recentErrors?: Array<{ message: string }> } };

async function lastError(env: Awaited<ReturnType<typeof createEnv>>): Promise<string | null> {
  const data = await env.harness.getData<Health>("health", { companyId: COMPANY });
  return data.health.lastError?.message ?? null;
}

describe("renamed repository (#266)", () => {
  it("follows GitHub's 301 and moves the link, key and URL to the new name", async () => {
    const env = await createEnv({ repositories: ["app", "app-renamed"] });
    const raw = env.fake.addIssue({ number: 7, title: "Old repo task", labels: ["paperclip"] });
    await env.sync();
    const [issue] = await env.issues();
    expect(issue!.externalUrl).toBe("https://github.com/acme/app/issues/7");

    raw.repo = "acme/app-renamed";
    env.fake.renames.set("acme/app", "acme/app-renamed");
    env.fake.requests.length = 0;
    await env.sync();
    await env.sync();

    const redirected = env.fake.requests.filter((r) => r.url.startsWith(`${API}/repos/acme/app/`));
    expect(redirected.length).toBeGreaterThan(0);
    expect(env.fake.requests.some((r) => r.url === `${API}/repos/acme/app-renamed/issues/7`)).toBe(true);
    expect(await lastError(env)).toBeNull();

    const [after] = await env.issues();
    expect(after!.id).toBe(issue!.id);
    expect(after!.externalUrl).toBe("https://github.com/acme/app-renamed/issues/7");
    expect(after!.status).toBe(issue!.status);

    // The stored link now reads the new name directly: no more redirects.
    env.fake.requests.length = 0;
    await env.sync();
    expect(env.fake.requests.filter((r) => r.url.includes("/repos/acme/app/issues/7"))).toHaveLength(0);
  });

  it("follows 307 for writes and refuses a redirect to another origin", async () => {
    const env = await createEnv();
    const raw = env.fake.addIssue({ number: 3, title: "Task" });
    raw.repo = "acme/next";
    env.fake.renames.set("acme/app", "acme/next");
    const client = new GitHubClient(API, "t0ken", (u, i) => env.fake.fetch(u, i), async () => {});

    expect((await client.getIssue("acme/app", 3))?.number).toBe(3);
    await client.addComment("acme/app", 3, "hello");
    expect(env.fake.comments.at(-1)?.body).toBe("hello");

    env.fake.redirectOrigin = "https://evil.example";
    await expect(client.getIssue("acme/app", 3)).rejects.toThrow(GitHubError);
    await expect(client.getIssue("acme/app", 3)).rejects.toThrow("returned 301");
    expect(env.fake.requests.some((r) => r.url.startsWith("https://evil.example"))).toBe(false);
  });

  it("stops after a redirect loop", async () => {
    const env = await createEnv();
    env.fake.renames.set("acme/app", "acme/app");
    const client = new GitHubClient(API, "t0ken", (u, i) => env.fake.fetch(u, i), async () => {});
    await expect(client.getIssue("acme/app", 1)).rejects.toThrow("redirected more than");
  });
});

describe("reviewer of a running review (#266)", () => {
  const routing = {
    triageAgentId: "agent-triage",
    deliveryAgent: "QA",
    reviewerAgent: "Manager",
    labelsWake: true,
    rules: [{ kind: "label", match: "dev", agentId: "agent-dev" }],
  };

  async function inReview(reviewer: string) {
    const env = await createEnv({ runMode: "symphony_compatible", routing });
    env.fake.addIssue({ number: 1, title: "Task", labels: ["paperclip"] });
    await env.sync();
    const [issue] = await env.issues();
    expect(issue!.assigneeAgentId).toBe("agent-qa");
    await env.harness.ctx.issues.update(issue!.id, { reviewerAgentId: reviewer } as never, COMPANY);
    await env.harness.ctx.issues.update(issue!.id, { status: "in_review", executionState: { status: "pending" } } as never, COMPANY);
    return { env, issueId: issue!.id };
  }

  function reviewers(issue: { executionPolicy?: { stages: Array<{ type: string; participants: Array<{ agentId?: string | null }> }> } | null }) {
    return (issue.executionPolicy?.stages ?? []).filter((s) => s.type === "review").flatMap((s) => s.participants.map((p) => p.agentId));
  }

  it("routes the task without touching a different running reviewer, and counts no error", async () => {
    const { env, issueId } = await inReview("agent-paused");
    env.clock.advance(3_600_000);
    env.fake.touch(1, { labels: ["paperclip", "dev"] });
    await env.sync();

    const issue = (await env.issues()).find((i) => i.id === issueId)!;
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(reviewers(issue)).toEqual(["agent-paused"]);
    expect(await lastError(env)).toBeNull();
  });

  it("treats the reviewer the review already has as a no-op", async () => {
    const { env, issueId } = await inReview("agent-triage");
    env.clock.advance(3_600_000);
    env.fake.touch(1, { labels: ["paperclip", "dev"] });
    await env.sync();

    const issue = (await env.issues()).find((i) => i.id === issueId)!;
    expect(issue.assigneeAgentId).toBe("agent-dev");
    expect(reviewers(issue)).toEqual(["agent-triage"]);
    expect(await lastError(env)).toBeNull();
  });

  it("still refuses a real reviewer change during a review (the error is not masked)", async () => {
    const { env, issueId } = await inReview("agent-triage");
    await expect(env.harness.ctx.issues.update(issueId, { reviewerAgentId: "agent-dev" } as never, COMPANY))
      .rejects.toThrow("Cannot change the reviewer of an issue with a review in progress");
  });
});
