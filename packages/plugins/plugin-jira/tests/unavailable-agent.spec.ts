import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { auditAgentRefs, resolveRoute } from "../src/routing.js";
import type { ExternalTask } from "../src/types.js";
import { doc, para } from "./fake-jira.js";
import { AGENTS, COMPANY, baseConfig, createEnv } from "./env.js";

function task(): ExternalTask {
  return {
    providerKey: "jira", externalId: "1", externalKey: "TMS-1", title: "Task", description: null,
    state: { name: "Backlog", category: "idle" }, priority: null, assignees: [], labels: [], blockedBy: [],
    url: null, branchName: null, dueAt: null, createdAt: null, updatedAt: null, revision: null,
    envelope: {
      siteHost: "example.atlassian.net", projectKey: "TMS", issueType: "Story", statusId: "10000", statusCategoryKey: "new",
      rawPriority: null, components: [], parentKey: null, attachments: [], webLinks: [], acceptanceCriteria: null,
      customFields: {}, lossyNodes: [], stateMapped: true,
    },
  };
}

const parse = (routing: Record<string, unknown>) => parseConfig(baseConfig({ routing })).config;
// Without the built-in delivery agent, so only the default and triage routes apply.
const noDelivery = (routing: Record<string, unknown>) => ({ ...parse(routing), deliveryAgent: null });

describe("triage agent that is no longer invokable (paperclip#35)", () => {
  it("does not route to a terminated triage agent and says why", () => {
    const r = resolveRoute(task(), noDelivery({ triageAgentId: "agent-gone" }), AGENTS);
    expect(r).toMatchObject({ agentId: null, ruleKind: "triage_fallback", unresolved: true });
    expect(r.warnings.join(" ")).toContain("triage agent targets agent Retired in status terminated");
  });

  it("does not route to a paused or deleted triage agent", () => {
    expect(resolveRoute(task(), noDelivery({ triageAgentId: "agent-paused" }), AGENTS).agentId).toBeNull();
    const missing = resolveRoute(task(), noDelivery({ triageAgentId: "agent-deleted" }), AGENTS);
    expect(missing.agentId).toBeNull();
    expect(missing.warnings.join(" ")).toContain("missing agent agent-deleted");
  });

  it("falls back to the default agent before the triage agent", () => {
    const r = resolveRoute(task(), noDelivery({ triageAgentId: "agent-gone", defaultAgentId: "agent-dev" }), AGENTS);
    expect(r).toMatchObject({ agentId: "agent-dev", ruleKind: "default_route", unresolved: false });
  });
});

describe("agent references in the connector settings (paperclip#35)", () => {
  it("lists every setting that names a missing or unavailable agent", () => {
    const config = parse({
      deliveryAgent: "Retired",
      reviewerAgent: "Nobody",
      defaultAgentId: "agent-paused",
      triageAgentId: "agent-gone",
      rules: [
        { kind: "label", match: "needs-qa", agentId: "agent-qa" },
        { kind: "label", match: "old", agentId: "agent-deleted" },
      ],
    });
    expect(auditAgentRefs(config, AGENTS)).toEqual([
      "routing.deliveryAgent references agent Retired in status terminated",
      "routing.reviewerAgent references \"Nobody\", which is not an agent of this company",
      "routing.defaultAgentId references agent Sleeper in status paused",
      "routing.triageAgentId references agent Retired in status terminated",
      "routing rule label \"old\" references agent-deleted, which is not an agent of this company",
    ]);
  });

  it("is empty when every referenced agent is available", () => {
    expect(auditAgentRefs(parse({ deliveryAgent: "Developer", triageAgentId: "agent-triage" }), AGENTS)).toEqual([]);
  });

  it("shows the stale triage reference in the connector health while the delivery agent takes the task", async () => {
    const env = await createEnv({ routing: { triageAgentId: "agent-gone" } });
    env.fake.addIssue({ id: "10001", key: "TMS-826", summary: "Task", description: doc(para("scope")) });
    await env.sync();

    const imported = await env.issues();
    expect(imported.map((i) => i.assigneeAgentId)).toEqual(["agent-dev"]);
    const { health } = await env.harness.getData<{ health: { warnings: string[] } }>("health", { companyId: COMPANY });
    expect(health.warnings).toContain("routing.triageAgentId references agent Retired in status terminated");
  });

  it("refuses the import with a visible error instead of assigning a terminated agent", async () => {
    const env = await createEnv({ routing: { deliveryAgent: "Retired", triageAgentId: "agent-gone" } });
    env.fake.addIssue({ id: "10001", key: "TMS-826", summary: "Task", description: doc(para("scope")) });
    await env.sync();

    expect(await env.issues()).toEqual([]);
    const { health } = await env.harness.getData<{ health: { warnings: string[]; lastError: { message: string } | null } }>("health", { companyId: COMPANY });
    expect(health.warnings).toEqual(expect.arrayContaining([
      "routing.deliveryAgent references agent Retired in status terminated",
      "routing.triageAgentId references agent Retired in status terminated",
    ]));
    expect(health.lastError?.message).toContain("no available routing target for TMS-826");
    expect(health.lastError?.message).toContain("triage agent targets agent Retired in status terminated");
  });
});
