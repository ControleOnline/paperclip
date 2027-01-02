import { vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest, { SYNC_JOB_KEY } from "../src/manifest.js";
import { RateLimiter } from "../src/trello-client.js";
import { createTrelloPlugin } from "../src/worker.js";
import { BOARD, FakeTrello } from "./fake-trello.js";

export const COMPANY = "co-1";

export const AGENTS = [
  { id: "agent-dev", name: "Developer", urlKey: "developer", status: "idle" },
  { id: "agent-ops", name: "DevOps", urlKey: "devops", status: "idle" },
  { id: "agent-triage", name: "Manager", urlKey: "manager", status: "idle" },
];

export function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    apiKey: { type: "secret_ref", secretId: "secret-trello-key" },
    apiToken: { type: "secret_ref", secretId: "secret-trello-token" },
    board: `https://trello.com/b/${BOARD}/delivery`,
    projectId: "proj-1",
    paperclipBaseUrl: "https://paperclip.test/ABC",
    routing: { triageAgentId: "agent-triage" },
    writeBack: {
      lists: [
        { paperclipStatus: "in_progress", list: "Doing" },
        { paperclipStatus: "in_review", list: "Review" },
        { paperclipStatus: "done", list: "Done" },
      ],
    },
    ...overrides,
  };
}

export async function createEnv(configOverrides: Record<string, unknown> = {}, agents: typeof AGENTS = AGENTS) {
  let now = Date.parse("2026-12-04T12:00:00.000Z");
  const clock = {
    now: () => new Date(now),
    advance: (ms: number) => {
      now += ms;
    },
  };
  const fake = new FakeTrello(clock.now);
  const harness = createTestHarness({ manifest, config: baseConfig(configOverrides) });
  harness.seed({
    companies: [{ id: COMPANY, name: "Acme" } as never],
    agents: agents.map((a) => ({ ...a, companyId: COMPANY }) as never),
  });
  const plugin = createTrelloPlugin({ fetch: fake.fetch, now: clock.now, limiter: new RateLimiter(10_000) });
  await plugin.definition.setup(harness.ctx);
  const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
  const sync = async () => {
    clock.advance(5 * 60_000);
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
