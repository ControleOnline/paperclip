import { vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest, { SYNC_JOB_KEY } from "../src/manifest.js";
import { createGitHubIssuesPlugin } from "../src/worker.js";
import { FakeGitHub, OWNER } from "./fake-github.js";

export const COMPANY = "co-1";

export const AGENTS = [
  { id: "agent-dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "agent-qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
  { id: "agent-triage", name: "Manager", urlKey: "manager", role: "ceo", status: "idle" },
  { id: "agent-paused", name: "Sleeper", urlKey: "sleeper", role: "general", status: "paused" },
];

export function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    authMode: "token",
    token: { type: "secret_ref", secretId: "secret-gh-token" },
    owner: OWNER,
    repositories: ["app"],
    labels: ["paperclip"],
    projectId: "proj-1",
    paperclipBaseUrl: "https://paperclip.test/ACME",
    routing: {
      triageAgentId: "agent-triage",
      rules: [{ kind: "label", match: "bug", agentId: "agent-dev" }],
    },
    syncMode: "import_only",
    // sync() advances the clock 10 min per round; the interval itself is covered in sync-interval.spec.ts
    syncIntervalMinutes: 5,
    writeBack: {
      transitions: [
        { paperclipStatus: "in_progress", addLabels: ["in-progress"] },
        { paperclipStatus: "in_review", addLabels: ["review"], removeLabels: ["in-progress"] },
      ],
    },
    ...overrides,
  };
}

export async function createEnv(configOverrides: Record<string, unknown> = {}) {
  let now = Date.parse("2026-12-04T12:00:00.000Z");
  const clock = {
    now: () => new Date(now),
    advance: (ms: number) => {
      now += ms;
    },
  };
  const fake = new FakeGitHub(() => now);
  const harness = createTestHarness({ manifest, config: baseConfig(configOverrides) });
  harness.seed({
    companies: [{ id: COMPANY, name: "Acme" } as never],
    agents: AGENTS.map((a) => ({ ...a, companyId: COMPANY }) as never),
  });
  const plugin = createGitHubIssuesPlugin({ fetch: (u, i) => fake.fetch(u, i), now: clock.now });
  await plugin.definition.setup(harness.ctx);
  const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
  const sync = async () => {
    clock.advance(10 * 60_000);
    await harness.runJob(SYNC_JOB_KEY, { trigger: "schedule" });
  };
  const issues = () => harness.ctx.issues.list({ companyId: COMPANY });
  const comments = (issueId: string) => harness.ctx.issues.listComments(issueId, COMPANY);
  const updateIssue = async (issueId: string, patch: Record<string, unknown>) => {
    clock.advance(60_000);
    await harness.ctx.issues.update(issueId, patch as never, COMPANY);
    await harness.emit("issue.updated", {}, { entityId: issueId, entityType: "issue", companyId: COMPANY });
  };
  return { fake, harness, plugin, clock, wake, sync, issues, comments, updateIssue };
}
