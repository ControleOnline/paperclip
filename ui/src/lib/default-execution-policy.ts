import type { IssueExecutionPolicy } from "@paperclipai/shared";

/**
 * ControleOnline fork (#37): the panel edits the default execution policy of
 * a company or project as one reviewer agent. Other stages of a stored policy
 * are kept when the reviewer changes.
 */
export function defaultReviewerAgentId(policy: IssueExecutionPolicy | null | undefined): string | null {
  const review = policy?.stages?.find((stage) => stage.type === "review");
  return review?.participants.find((participant) => participant.type === "agent" && participant.agentId)?.agentId ?? null;
}

export function withDefaultReviewer(
  policy: IssueExecutionPolicy | null | undefined,
  agentId: string | null,
): IssueExecutionPolicy | null {
  const otherStages = (policy?.stages ?? []).filter((stage) => stage.type !== "review");
  const stages = agentId
    ? [{ type: "review" as const, approvalsNeeded: 1 as const, participants: [{ type: "agent" as const, agentId, userId: null }] }, ...otherStages]
    : otherStages;
  if (stages.length === 0) return null;
  return { ...(policy ?? {}), mode: policy?.mode ?? "normal", commentRequired: true, stages } as IssueExecutionPolicy;
}
