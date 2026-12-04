import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { parseCommand, resolveRoute } from "../src/routing.js";
import type { ExternalTask } from "../src/types.js";
import { AGENTS, baseConfig } from "./env.js";

function task(overrides: Partial<ExternalTask> = {}, custom: Record<string, unknown> = {}): ExternalTask {
  return {
    providerKey: "jira",
    externalId: "1",
    externalKey: "TMS-1",
    title: "Task",
    description: null,
    state: { name: "Backlog", category: "backlog" },
    priority: null,
    assignees: [],
    labels: [],
    blockedBy: [],
    url: "https://example.atlassian.net/browse/TMS-1",
    branchName: null,
    dueAt: null,
    createdAt: null,
    updatedAt: null,
    revision: null,
    envelope: {
      siteHost: "example.atlassian.net",
      projectKey: "TMS",
      issueType: "Story",
      statusId: "10000",
      statusCategoryKey: "new",
      rawPriority: null,
      components: [],
      parentKey: null,
      attachments: [],
      webLinks: [],
      acceptanceCriteria: null,
      customFields: custom,
      lossyNodes: [],
      stateMapped: true,
    },
    ...overrides,
  };
}

const config = parseConfig(baseConfig({
  routing: {
    triageAgentId: "agent-triage",
    defaultAgentId: "agent-dev",
    rules: [
      { kind: "custom_field", field: "customfield_1", match: "QA", agentId: "agent-qa" },
      { kind: "label", match: "needs-qa", agentId: "agent-qa" },
      { kind: "state_lane", match: "Testing", agentId: "agent-qa" },
      { kind: "user_mapping", match: "acc-dev", agentId: "agent-dev" },
      { kind: "label", match: "sleepy", agentId: "agent-paused" },
    ],
  },
})).config;

describe("routing pipeline", () => {
  it("prefers a custom field over labels and lanes", () => {
    const r = resolveRoute(task({ labels: ["needs-qa"] }, { customfield_1: { value: "qa" } }), config, AGENTS);
    expect(r).toMatchObject({ agentId: "agent-qa", ruleKind: "custom_field", unresolved: false });
  });

  it("matches configured and namespaced labels", () => {
    expect(resolveRoute(task({ labels: ["needs-qa"] }), config, AGENTS).ruleKind).toBe("label");
    expect(resolveRoute(task({ labels: ["pc:agent/developer"] }), config, AGENTS)).toMatchObject({ agentId: "agent-dev", ruleKind: "label" });
  });

  it("matches state lanes by name and user mappings by account id", () => {
    expect(resolveRoute(task({ state: { name: "Testing", category: "review" } }), config, AGENTS)).toMatchObject({ agentId: "agent-qa", ruleKind: "state_lane" });
    const assignee = { providerKey: "jira", externalUserId: "acc-dev", displayName: "Dev", mappedUserId: null, mappedAgentId: null, isConnectorServiceAccount: false };
    expect(resolveRoute(task({ assignees: [assignee] }), config, AGENTS)).toMatchObject({ agentId: "agent-dev", ruleKind: "user_mapping" });
  });

  it("falls through paused agents with a warning and uses the default route", () => {
    const r = resolveRoute(task({ labels: ["sleepy"] }), config, AGENTS);
    expect(r).toMatchObject({ agentId: "agent-dev", ruleKind: "default_route" });
    expect(r.warnings.join(" ")).toContain("paused");
  });

  it("uses the triage fallback when nothing matches", () => {
    const noDefault = { ...config, defaultAgentId: null };
    expect(resolveRoute(task(), noDefault, AGENTS)).toMatchObject({ agentId: "agent-triage", ruleKind: "triage_fallback", unresolved: true });
  });

  it("lets a strict comment command win", () => {
    expect(resolveRoute(task({ labels: ["needs-qa"] }), config, AGENTS, "Developer")).toMatchObject({ agentId: "agent-dev", ruleKind: "comment_command" });
  });

  it("changes the fingerprint only when routing inputs change", () => {
    const a = resolveRoute(task({ labels: ["x"] }), config, AGENTS).fingerprint;
    expect(resolveRoute(task({ labels: ["x"], title: "Other" }), config, AGENTS).fingerprint).toBe(a);
    expect(resolveRoute(task({ labels: ["y"] }), config, AGENTS).fingerprint).not.toBe(a);
  });
});

describe("strict comment commands", () => {
  it("parses line-anchored commands only", () => {
    expect(parseCommand("Hi\n/paperclip assign qa")).toEqual({ verb: "assign", args: "qa" });
    expect(parseCommand("/paperclip status")).toEqual({ verb: "status", args: "" });
    expect(parseCommand("please /paperclip assign qa")).toBeNull();
    expect(parseCommand("/paperclip delete everything")).toBeNull();
  });
});
