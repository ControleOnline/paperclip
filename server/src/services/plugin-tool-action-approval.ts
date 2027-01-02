/**
 * ControleOnline fork (#127): host side of `tool.actions.approve`.
 *
 * Lets a plugin list pending tool-action review cards (`request_confirmation`
 * whose payload carries the server-owned `toolAction` block) and approve them
 * on behalf of an active human member. Every other card kind is refused: the
 * plugin can never answer an owner question, a production approval, a secret
 * proposal or a plain confirmation through this surface.
 *
 * The decision still runs through the tool gateway's own approve path, so the
 * signed-target check, expiry, formal-approval gate, remembered permission,
 * the accepted/rejected activity entry and the continuation wake stay exactly
 * as for a human clicking "Approve action". The plugin writes its own readable
 * audit line through `ctx.activity.log`.
 */
import { and, asc, desc, eq, isNotNull, notInArray } from "drizzle-orm";
import {
  companies,
  companyMemberships,
  issueThreadInteractions,
  issues as issuesTable,
  toolActionRequests,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import type { PluginPendingToolAction, PluginToolActionApprovalResult } from "@paperclipai/plugin-sdk";

export const TOOL_TARGET_CHANGED_CODE = "approved_tool_target_changed";
export const TOOL_TARGET_CHANGED_REASON =
  "Alvo alterado desde o pedido: card dispensado automaticamente. Refaça a chamada da ferramenta.";

type ToolReviewActor = { agentId?: string | null; userId?: string | null };

export interface PluginToolActionApprovalDeps {
  db: Db;
  approveToolActionRequest?: (input: {
    companyId: string;
    issueId: string;
    interactionId: string;
    actionRequestId: string;
    rememberAction?: boolean;
    actor: ToolReviewActor;
  }) => Promise<unknown>;
  declineToolActionRequest?: (input: {
    companyId: string;
    issueId: string;
    interactionId: string;
    actionRequestId: string;
    reason?: string;
    actor: ToolReviewActor;
  }) => Promise<unknown>;
  /** Throws unless `userId` is an active, non-viewer human member. */
  requireActiveHumanMember: (companyId: string, userId: string) => Promise<void>;
}

type ToolActionPayload = {
  actionRequestId?: unknown;
  toolName?: unknown;
  toolDisplayName?: unknown;
  appDisplayName?: unknown;
  connectionId?: unknown;
  risk?: unknown;
  rememberActionScope?: unknown;
  argumentsSummaryJson?: unknown;
};

function readToolAction(payload: unknown): ToolActionPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const toolAction = (payload as { toolAction?: unknown }).toolAction;
  return toolAction && typeof toolAction === "object" ? (toolAction as ToolActionPayload) : null;
}

const str = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { reasonCode?: unknown; code?: unknown };
  return str(record.reasonCode) ?? str(record.code);
}

export function createPluginToolActionApproval(deps: PluginToolActionApprovalDeps) {
  const { db } = deps;

  /**
   * Who the decision is attributed to: the plugin's configured user, else the
   * company's default responsible user, else its oldest active owner.
   */
  async function resolveApprover(companyId: string, requested: string | null | undefined) {
    if (requested) return requested;
    const [company] = await db
      .select({ defaultResponsibleUserId: companies.defaultResponsibleUserId })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);
    if (company?.defaultResponsibleUserId) return company.defaultResponsibleUserId;
    const [owner] = await db
      .select({ principalId: companyMemberships.principalId })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
        eq(companyMemberships.membershipRole, "owner"),
      ))
      .orderBy(asc(companyMemberships.createdAt))
      .limit(1);
    return owner?.principalId ?? null;
  }

  async function listPending(input: { companyId: string; issueId?: string; limit?: number }): Promise<PluginPendingToolAction[]> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const rows = await db
      .select({
        request: toolActionRequests,
        interaction: issueThreadInteractions,
        issueIdentifier: issuesTable.identifier,
      })
      .from(toolActionRequests)
      .innerJoin(issueThreadInteractions, eq(issueThreadInteractions.id, toolActionRequests.interactionId))
      .innerJoin(issuesTable, eq(issuesTable.id, issueThreadInteractions.issueId))
      .where(and(
        eq(toolActionRequests.companyId, input.companyId),
        eq(toolActionRequests.status, "pending"),
        isNotNull(toolActionRequests.signedArguments),
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.kind, "request_confirmation"),
        eq(issueThreadInteractions.status, "pending"),
        notInArray(issuesTable.status, ["done", "cancelled"]),
        ...(input.issueId ? [eq(issueThreadInteractions.issueId, input.issueId)] : []),
      ))
      .orderBy(desc(toolActionRequests.createdAt))
      .limit(limit);
    const result: PluginPendingToolAction[] = [];
    for (const row of rows) {
      const toolAction = readToolAction(row.interaction.payload);
      if (!toolAction || toolAction.actionRequestId !== row.request.id) continue;
      const risk = toolAction.risk === "read" || toolAction.risk === "destructive" ? toolAction.risk : "write";
      result.push({
        issueId: row.interaction.issueId,
        issueIdentifier: row.issueIdentifier ?? null,
        interactionId: row.interaction.id,
        actionRequestId: row.request.id,
        toolName: str(toolAction.toolName) ?? "unknown",
        toolDisplayName: str(toolAction.toolDisplayName),
        appDisplayName: str(toolAction.appDisplayName),
        connectionId: str(toolAction.connectionId),
        risk,
        requestedByAgentId: row.request.requestedByAgentId ?? row.interaction.createdByAgentId ?? null,
        rememberable: str(toolAction.rememberActionScope) !== null,
        formalApprovalRequired: row.request.approvalId !== null,
        argumentsSummary: toolAction.argumentsSummaryJson ?? null,
        createdAt: row.request.createdAt.toISOString(),
      });
    }
    return result;
  }

  async function approve(input: {
    companyId: string;
    issueId: string;
    interactionId: string;
    actorUserId?: string | null;
    rememberAction?: boolean;
  }): Promise<PluginToolActionApprovalResult> {
    const [interaction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(and(
        eq(issueThreadInteractions.id, input.interactionId),
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.issueId),
      ))
      .limit(1);
    if (!interaction) throw new Error(`Interaction "${input.interactionId}" not found for this issue`);
    const toolAction = interaction.kind === "request_confirmation" ? readToolAction(interaction.payload) : null;
    const actionRequestId = str(toolAction?.actionRequestId);
    // Never resolve a card that is not a tool-action review.
    if (!toolAction || !actionRequestId) {
      throw new Error("Only tool-action review cards (request_confirmation with toolAction) can be approved by a plugin");
    }

    const approverUserId = await resolveApprover(input.companyId, input.actorUserId);
    const base: PluginToolActionApprovalResult = {
      outcome: "failed",
      approverUserId,
      rememberedAction: false,
      executionStatus: null,
      errorCode: null,
      errorMessage: null,
    };
    if (!approverUserId) {
      return { ...base, errorCode: "approver_unavailable", errorMessage: "No active human member to attribute the approval to" };
    }
    await deps.requireActiveHumanMember(input.companyId, approverUserId);
    if (interaction.status !== "pending") return { ...base, outcome: "already_resolved" };
    if (!deps.approveToolActionRequest || !deps.declineToolActionRequest) {
      return { ...base, errorCode: "tool_review_unavailable", errorMessage: "Tool review resolution is unavailable" };
    }

    const [request] = await db
      .select({ approvalId: toolActionRequests.approvalId })
      .from(toolActionRequests)
      .where(and(eq(toolActionRequests.id, actionRequestId), eq(toolActionRequests.companyId, input.companyId)))
      .limit(1);
    // A formal board approval (production gate) is never answered by a plugin.
    if (request?.approvalId) {
      return { ...base, errorCode: "formal_approval_required", errorMessage: "This action needs a formal board approval" };
    }

    const rememberAction = input.rememberAction === true && str(toolAction.rememberActionScope) !== null;
    const reviewRef = {
      companyId: input.companyId,
      issueId: input.issueId,
      interactionId: interaction.id,
      actionRequestId,
      actor: { agentId: null, userId: approverUserId },
    };
    let approval: unknown;
    try {
      approval = await deps.approveToolActionRequest({ ...reviewRef, rememberAction });
    } catch (error) {
      const errorCode = errorCodeOf(error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorCode !== TOOL_TARGET_CHANGED_CODE) return { ...base, errorCode, errorMessage };
      // The reviewed target changed: dismiss the card with that reason. The
      // decline settles the review and wakes the agent to redo the call.
      await deps.declineToolActionRequest({ ...reviewRef, reason: TOOL_TARGET_CHANGED_REASON });
      return { ...base, outcome: "target_changed", errorCode, errorMessage };
    }

    const status = approval && typeof approval === "object" ? str((approval as { status?: unknown }).status) : null;
    let errorCode: string | null = null;
    let errorMessage = approval && typeof approval === "object" ? str((approval as { error?: unknown }).error) : null;
    if (status === "failed") {
      const [invocation] = await db
        .select({ errorCode: toolInvocations.errorCode, errorMessage: toolInvocations.errorMessage })
        .from(toolInvocations)
        .innerJoin(toolActionRequests, eq(toolActionRequests.invocationId, toolInvocations.id))
        .where(eq(toolActionRequests.id, actionRequestId))
        .limit(1);
      errorCode = invocation?.errorCode ?? null;
      errorMessage = invocation?.errorMessage ?? errorMessage;
    }
    return { ...base, outcome: "approved", rememberedAction: rememberAction, executionStatus: status, errorCode, errorMessage };
  }

  return { listPending, approve };
}
