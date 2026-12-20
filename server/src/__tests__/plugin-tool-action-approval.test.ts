import { describe, expect, it, vi } from "vitest";
import {
  companies,
  companyMemberships,
  issueThreadInteractions,
  toolActionRequests,
  type Db,
} from "@paperclipai/db";
import {
  createPluginToolActionApproval,
  TOOL_TARGET_CHANGED_CODE,
  TOOL_TARGET_CHANGED_REASON,
} from "../services/plugin-tool-action-approval.js";

// ControleOnline fork (#127): host side of `tool.actions.approve`.

type Rows = Map<unknown, Array<Record<string, unknown>>>;

/** Minimal drizzle-like reader: every chain resolves to the rows of its `from` table. */
function fakeDb(rows: Rows) {
  return {
    select: () => ({
      from: (table: unknown) => {
        const result = rows.get(table) ?? [];
        const chain: Record<string, unknown> = {};
        for (const step of ["innerJoin", "where", "orderBy"]) chain[step] = () => chain;
        chain.limit = () => Promise.resolve(result);
        return chain;
      },
    }),
  } as unknown as Db;
}

const companyId = "co-1";
const issueId = "issue-1";

function interaction(overrides: Record<string, unknown> = {}) {
  return {
    id: "int-1",
    companyId,
    issueId,
    kind: "request_confirmation",
    status: "pending",
    payload: { version: 1, prompt: "Approve", toolAction: { actionRequestId: "req-1", toolName: "transitionJiraIssue", rememberActionScope: "agent" } },
    ...overrides,
  };
}

function setup(rows: Rows, overrides: Partial<Parameters<typeof createPluginToolActionApproval>[0]> = {}) {
  const deps = {
    db: fakeDb(rows),
    approveToolActionRequest: vi.fn(async () => ({ status: "approved" })),
    declineToolActionRequest: vi.fn(async () => ({})),
    requireActiveHumanMember: vi.fn(async () => undefined),
    ...overrides,
  };
  return { deps, service: createPluginToolActionApproval(deps) };
}

const call = { companyId, issueId, interactionId: "int-1" };

describe("plugin tool-action approval", () => {
  it("approves through the gateway as the company's default responsible user", async () => {
    const { deps, service } = setup(new Map<unknown, Array<Record<string, unknown>>>([
      [issueThreadInteractions, [interaction()]],
      [companies, [{ defaultResponsibleUserId: "user-1" }]],
      [toolActionRequests, [{ approvalId: null }]],
    ]));
    const result = await service.approve({ ...call, rememberAction: true });
    expect(result).toMatchObject({ outcome: "approved", approverUserId: "user-1", rememberedAction: true, executionStatus: "approved" });
    expect(deps.requireActiveHumanMember).toHaveBeenCalledWith(companyId, "user-1");
    expect(deps.approveToolActionRequest).toHaveBeenCalledWith(expect.objectContaining({
      actionRequestId: "req-1",
      rememberAction: true,
      actor: { agentId: null, userId: "user-1" },
    }));
  });

  it("falls back to the oldest active owner", async () => {
    const { service } = setup(new Map<unknown, Array<Record<string, unknown>>>([
      [issueThreadInteractions, [interaction()]],
      [companies, [{ defaultResponsibleUserId: null }]],
      [companyMemberships, [{ principalId: "owner-1" }]],
      [toolActionRequests, [{ approvalId: null }]],
    ]));
    expect((await service.approve(call)).approverUserId).toBe("owner-1");
  });

  it("refuses any card that is not a tool-action review", async () => {
    const { deps, service } = setup(new Map<unknown, Array<Record<string, unknown>>>([
      [issueThreadInteractions, [interaction({ payload: { version: 1, prompt: "Deploy to production?" } })]],
    ]));
    await expect(service.approve({ ...call, actorUserId: "user-1" })).rejects.toThrow(/Only tool-action review cards/);
    expect(deps.approveToolActionRequest).not.toHaveBeenCalled();
  });

  it("never answers a formal board approval", async () => {
    const { deps, service } = setup(new Map<unknown, Array<Record<string, unknown>>>([
      [issueThreadInteractions, [interaction()]],
      [toolActionRequests, [{ approvalId: "approval-1" }]],
    ]));
    const result = await service.approve({ ...call, actorUserId: "user-1" });
    expect(result).toMatchObject({ outcome: "failed", errorCode: "formal_approval_required" });
    expect(deps.approveToolActionRequest).not.toHaveBeenCalled();
  });

  it("reports an already resolved card without calling the gateway", async () => {
    const { deps, service } = setup(new Map<unknown, Array<Record<string, unknown>>>([
      [issueThreadInteractions, [interaction({ status: "accepted" })]],
    ]));
    expect((await service.approve({ ...call, actorUserId: "user-1" })).outcome).toBe("already_resolved");
    expect(deps.approveToolActionRequest).not.toHaveBeenCalled();
  });

  it("dismisses the card with a reason when the target changed", async () => {
    const targetChanged = Object.assign(new Error("target changed"), { reasonCode: TOOL_TARGET_CHANGED_CODE });
    const { deps, service } = setup(
      new Map<unknown, Array<Record<string, unknown>>>([
        [issueThreadInteractions, [interaction()]],
        [toolActionRequests, [{ approvalId: null }]],
      ]),
      { approveToolActionRequest: vi.fn(async () => { throw targetChanged; }) },
    );
    const result = await service.approve({ ...call, actorUserId: "user-1" });
    expect(result).toMatchObject({ outcome: "target_changed", errorCode: TOOL_TARGET_CHANGED_CODE });
    expect(deps.declineToolActionRequest).toHaveBeenCalledWith(expect.objectContaining({
      actionRequestId: "req-1",
      reason: TOOL_TARGET_CHANGED_REASON,
    }));
  });

  it("returns other gateway refusals as failed without declining", async () => {
    const refused = Object.assign(new Error("expired"), { reasonCode: "action_request_expired" });
    const { deps, service } = setup(
      new Map<unknown, Array<Record<string, unknown>>>([
        [issueThreadInteractions, [interaction()]],
        [toolActionRequests, [{ approvalId: null }]],
      ]),
      { approveToolActionRequest: vi.fn(async () => { throw refused; }) },
    );
    expect(await service.approve({ ...call, actorUserId: "user-1" })).toMatchObject({ outcome: "failed", errorCode: "action_request_expired" });
    expect(deps.declineToolActionRequest).not.toHaveBeenCalled();
  });

  it("lists only pending tool-action cards whose request matches", async () => {
    const createdAt = new Date("2026-12-19T12:00:00Z");
    const { service } = setup(new Map<unknown, Array<Record<string, unknown>>>([
      [toolActionRequests, [
        { request: { id: "req-1", requestedByAgentId: "agent-1", approvalId: null, createdAt }, interaction: interaction(), issueIdentifier: "CON-1" },
        { request: { id: "req-x", requestedByAgentId: "agent-1", approvalId: null, createdAt }, interaction: interaction({ id: "int-2" }), issueIdentifier: "CON-1" },
      ]],
    ]));
    const list = await service.listPending({ companyId });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ interactionId: "int-1", toolName: "transitionJiraIssue", requestedByAgentId: "agent-1", rememberable: true, formalApprovalRequired: false });
  });
});
