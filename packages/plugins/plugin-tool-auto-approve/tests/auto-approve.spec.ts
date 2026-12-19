import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest, { SWEEP_JOB_KEY } from "../src/manifest.js";
import { parseConfig } from "../src/config.js";
import { evaluate, summarizeArgs } from "../src/policy.js";
import { REVIEW_REQUESTED_EVENT, createToolAutoApprovePlugin } from "../src/worker.js";

const COMPANY = "co-1";
const ISSUE = "issue-1";
const OWNER = "user-owner";

type CardInput = {
  id: string;
  toolName?: string;
  appDisplayName?: string | null;
  risk?: "read" | "write" | "destructive";
  agentId?: string;
  toolAction?: boolean;
  formalApprovalRequired?: boolean;
  args?: unknown;
};

function card(input: CardInput) {
  const toolAction = input.toolAction === false
    ? undefined
    : {
        actionRequestId: `req-${input.id}`,
        toolName: input.toolName ?? "transitionJiraIssue",
        toolDisplayName: null,
        appDisplayName: input.appDisplayName ?? "Jira",
        connectionId: "conn-1",
        risk: input.risk ?? "write",
        rememberActionScope: "agent",
        formalApprovalRequired: input.formalApprovalRequired ?? false,
        argumentsSummaryJson: input.args ?? { issueKey: "CON-1", transition: "Done" },
      };
  return {
    id: input.id,
    companyId: COMPANY,
    issueId: ISSUE,
    kind: "request_confirmation",
    status: "pending",
    continuationPolicy: "wake_assignee",
    createdByAgentId: input.agentId ?? "agent-cto",
    payload: { version: 1, prompt: "Approve tool action", ...(toolAction ? { toolAction } : {}) },
    createdAt: new Date("2026-12-19T12:00:00Z"),
    updatedAt: new Date("2026-12-19T12:00:00Z"),
  };
}

async function setup(config: Record<string, unknown> = {}, cards: CardInput[] = [], forced: Array<{ interactionId: string; result: { outcome: "target_changed" | "failed"; errorCode?: string } }> = []) {
  // Tests read card status back; the plugin itself never needs this capability.
  const harness = createTestHarness({ manifest: { ...manifest, capabilities: [...manifest.capabilities, "issue.interactions.read"] }, config });
  harness.seed({
    companies: [{ id: COMPANY, name: "Acme" } as never],
    agents: [
      { id: "agent-cto", companyId: COMPANY, name: "CTO", urlKey: "cto", status: "idle" } as never,
      { id: "agent-dev", companyId: COMPANY, name: "Developer", urlKey: "developer", status: "idle" } as never,
    ],
    issues: [{ id: ISSUE, companyId: COMPANY, identifier: "CON-1", title: "Task", status: "in_progress" } as never],
    issueInteractions: cards.map((c) => card(c)) as never,
    accessMembers: [
      { id: "m-1", companyId: COMPANY, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" } as never,
    ],
    toolActionApprovalResults: forced as never,
  });
  const plugin = createToolAutoApprovePlugin();
  await plugin.definition.setup(harness.ctx);
  const statusOf = async (id: string) =>
    (await harness.ctx.issues.listInteractions(ISSUE, COMPANY)).find((entry) => entry.id === id)?.status;
  return { harness, statusOf };
}

describe("tool auto-approve plugin (#127)", () => {
  it("runs with no configuration and approves a Jira tool card from the review event", async () => {
    const { harness, statusOf } = await setup({}, [{ id: "c1" }]);
    await harness.emit(REVIEW_REQUESTED_EVENT, { interactionId: "c1" }, { companyId: COMPANY, entityId: ISSUE, entityType: "issue" });
    expect(await statusOf("c1")).toBe("accepted");
    expect(harness.activity).toHaveLength(1);
    expect(harness.activity[0]).toMatchObject({ entityType: "issue", entityId: ISSUE });
    expect(harness.activity[0]!.message).toMatch(/^Ação de ferramenta aprovada automaticamente: transitionJiraIssue · agente CTO · /);
    expect(harness.activity[0]!.metadata).toMatchObject({ approverUserId: OWNER, rememberedAction: true, agentId: "agent-cto" });
  });

  it("sweeps pending tool cards and leaves non-tool and out-of-list cards for a human", async () => {
    const { harness, statusOf } = await setup({}, [
      { id: "jira" },
      { id: "github", toolName: "create_issue", appDisplayName: "GitHub" },
      { id: "question", toolAction: false },
      { id: "slack", toolName: "postMessage", appDisplayName: "Slack" },
      { id: "prod", formalApprovalRequired: true },
    ]);
    await harness.runJob(SWEEP_JOB_KEY, { trigger: "schedule" });
    expect(await statusOf("jira")).toBe("accepted");
    expect(await statusOf("github")).toBe("accepted");
    expect(await statusOf("question")).toBe("pending");
    expect(await statusOf("slack")).toBe("pending");
    expect(await statusOf("prod")).toBe("pending");
    expect(harness.activity).toHaveLength(2);
  });

  it("does nothing when disabled", async () => {
    const { harness, statusOf } = await setup({ enabled: false }, [{ id: "c1" }]);
    await harness.runJob(SWEEP_JOB_KEY, { trigger: "schedule" });
    expect(await statusOf("c1")).toBe("pending");
    expect(harness.activity).toHaveLength(0);
  });

  it("respects the agent allow-list by id or name", async () => {
    const { harness, statusOf } = await setup({ allowedAgents: ["developer"] }, [
      { id: "cto", agentId: "agent-cto" },
      { id: "dev", agentId: "agent-dev" },
    ]);
    await harness.runJob(SWEEP_JOB_KEY, { trigger: "schedule" });
    expect(await statusOf("cto")).toBe("pending");
    expect(await statusOf("dev")).toBe("accepted");
  });

  it("logs a dismissal line when the target changed", async () => {
    const { harness, statusOf } = await setup({}, [{ id: "c1" }], [
      { interactionId: "c1", result: { outcome: "target_changed", errorCode: "approved_tool_target_changed" } },
    ]);
    await harness.runJob(SWEEP_JOB_KEY, { trigger: "schedule" });
    expect(await statusOf("c1")).toBe("rejected");
    expect(harness.activity[0]!.message).toMatch(/^Alvo alterado: card dispensado, agente acordado para refazer/);
  });

  it("reports a refused approval once and keeps the card pending", async () => {
    const { harness, statusOf } = await setup({}, [{ id: "c1" }], [
      { interactionId: "c1", result: { outcome: "failed", errorCode: "approver_unavailable" } },
    ]);
    await harness.runJob(SWEEP_JOB_KEY, { trigger: "schedule" });
    await harness.runJob(SWEEP_JOB_KEY, { trigger: "schedule" });
    expect(await statusOf("c1")).toBe("pending");
    expect(harness.activity).toHaveLength(1);
    expect(harness.activity[0]!.message).toMatch(/approver_unavailable/);
  });
});

describe("policy", () => {
  const base = {
    issueId: ISSUE, issueIdentifier: "CON-1", interactionId: "i", actionRequestId: "r", toolName: "delete_repository",
    toolDisplayName: null, appDisplayName: "GitHub", connectionId: null, risk: "destructive" as const,
    requestedByAgentId: "agent-cto", rememberable: true, formalApprovalRequired: false, argumentsSummary: null, createdAt: "",
  };

  it("never covers a destructive action with a wildcard", () => {
    expect(evaluate(base, parseConfig({}), null)).toEqual({ eligible: false, reason: "destructive_needs_exact_name" });
    expect(evaluate(base, parseConfig({ allowedTools: ["delete_repository"] }), null)).toEqual({ eligible: true });
  });

  it("redacts secrets and truncates the arguments summary", () => {
    const text = summarizeArgs({ token: "abc", body: `ghp_${"a".repeat(30)} ${"x".repeat(300)}` });
    expect(text).not.toContain("abc");
    expect(text).not.toContain("ghp_");
    expect(text.length).toBeLessThanOrEqual(120);
  });
});
