import { vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest, { SYNC_JOB_KEY } from "../src/manifest.js";
import { createJiraPlugin, type JiraPluginOptions } from "../src/worker.js";
import { FakeJira, SITE } from "./fake-jira.js";

export const COMPANY = "co-1";

export const AGENTS = [
  { id: "agent-dev", name: "Developer", urlKey: "developer", status: "idle" },
  { id: "agent-qa", name: "QA", urlKey: "qa", status: "idle" },
  { id: "agent-triage", name: "Manager", urlKey: "manager", status: "idle" },
  { id: "agent-paused", name: "Sleeper", urlKey: "sleeper", status: "paused" },
  { id: "agent-gone", name: "Retired", urlKey: "retired", status: "terminated" },
];

export function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    siteUrl: SITE,
    authMode: "oauth_connection",
    oauthAccessToken: { type: "secret_ref", secretId: "secret-access-token" },
    jql: "project = TMS AND status = 10007 ORDER BY rank",
    projectId: "proj-1",
    paperclipBaseUrl: "https://paperclip.test/TMS",
    acceptanceCriteriaField: "customfield_10050",
    stateMapping: [
      { status: "10007", category: "active" },
      { status: "Review", category: "active" },
      { status: "Testing", category: "review" },
      { status: "Done", category: "terminal" },
    ],
    routing: {
      triageAgentId: "agent-triage",
      rules: [{ kind: "state_lane", match: "10007", agentId: "agent-dev" }],
    },
    syncMode: "import_only",
    writeBack: {
      transitions: [
        { paperclipStatus: "in_review", transition: "Testing" },
        { paperclipStatus: "done", transition: "41" },
      ],
    },
    ...overrides,
  };
}

export async function createEnv(configOverrides: Record<string, unknown> = {}, pluginOptions: Omit<JiraPluginOptions, "fetch" | "now"> = {}) {
  const fake = new FakeJira();
  let now = Date.parse("2026-12-04T12:00:00.000Z");
  const clock = {
    now: () => new Date(now),
    advance: (ms: number) => {
      now += ms;
    },
  };
  const harness = createTestHarness({ manifest, config: baseConfig(configOverrides) });
  harness.seed({
    companies: [{ id: COMPANY, name: "Acme" } as never],
    agents: AGENTS.map((a) => ({ ...a, companyId: COMPANY }) as never),
  });
  const plugin = createJiraPlugin({ ...pluginOptions, fetch: fake.fetch, now: clock.now });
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
