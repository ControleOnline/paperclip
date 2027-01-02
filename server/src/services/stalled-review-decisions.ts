import { and, eq } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import type { StalledReviewDecisionAction } from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import {
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import {
  executeIssuePostCommitActions,
  issueService,
  type IssuePostCommitAction,
} from "./issues.js";

export interface StalledReviewDecisionActor {
  userId: string;
  runId?: string | null;
}

export interface DecideStalledReviewInput {
  issueId: string;
  companyId: string;
  action: StalledReviewDecisionAction;
  note?: string;
  /**
   * Withdraw the pending cards that are the review's only action paths and
   * decide anyway (paperclip#107). Without it, such a review stays a 409.
   */
  closePendingInteractions?: boolean;
  actor: StalledReviewDecisionActor;
}

/**
 * A review whose only maintained paths are pending interaction cards: the
 * board may close those cards and decide, instead of leaving the parent stuck
 * in `in_review` until someone answers every item of every card.
 */
function pendingCardOnlyInteractionIds(
  reviewAttention: { state: string; paths: Array<{ kind: string; ref?: string | null }> } | undefined,
): string[] {
  if (reviewAttention?.state !== "covered" || reviewAttention.paths.length === 0) return [];
  if (!reviewAttention.paths.every((path) => path.kind === "interaction" && path.ref)) return [];
  return [...new Set(reviewAttention.paths.map((path) => path.ref as string))];
}

export function stalledReviewDecisionService(db: Db) {
  const svc = issueService(db);
  return {
    decide: async (input: DecideStalledReviewInput) => {
      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitIssueActions: IssuePostCommitAction[] = [];
      const result = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const lockedIssue = await tx
          .select()
          .from(issues)
          .where(and(
            eq(issues.id, input.issueId),
            eq(issues.companyId, input.companyId),
            executionIssueCondition(),
          ))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!lockedIssue) throw notFound("Issue not found");
        if (lockedIssue.status !== "in_review") {
          throw conflict("Issue is no longer a stalled review", {
            issueId: lockedIssue.id,
            currentStatus: lockedIssue.status,
          });
        }

        const reviewAttention = await svc
          .listReviewAttention(lockedIssue.companyId, [lockedIssue], tx)
          .then((rows) => rows.get(lockedIssue.id));
        const pendingInteractionIds = pendingCardOnlyInteractionIds(reviewAttention);
        const closesPendingCards =
          input.closePendingInteractions === true && pendingInteractionIds.length > 0;
        if (reviewAttention?.state !== "stalled" && !closesPendingCards) {
          throw conflict("Issue is no longer a stalled review", {
            issueId: lockedIssue.id,
            reviewAttentionState: reviewAttention?.state ?? "none",
            ...(pendingInteractionIds.length > 0
              ? {
                  pendingInteractionIds,
                  remediation:
                    "Only pending cards hold this review. Send closePendingInteractions: true with a note to withdraw them and decide.",
                }
              : {}),
          });
        }

        const comment = input.note
          ? await svc.addComment(
              lockedIssue.id,
              input.note,
              { userId: input.actor.userId, runId: input.actor.runId ?? null },
              { authorType: "user" },
              tx,
            )
          : null;
        // Withdraw before the status change: a card can only be resolved while
        // its issue is open. Recorded verdicts stay on the card's result; the
        // undecided items remain visible as undecided (complete: false).
        const closedPendingInteractionIds: string[] = [];
        if (closesPendingCards) {
          const interactions = issueThreadInteractionService(txDb);
          for (const interactionId of pendingInteractionIds) {
            await interactions.withdrawInteraction(
              lockedIssue,
              interactionId,
              {
                reason: `Closed by the board's review decision (${input.action}); see the decision note.`,
              },
              { userId: input.actor.userId, runId: input.actor.runId ?? null },
            );
            closedPendingInteractionIds.push(interactionId);
          }
        }
        const status = input.action === "approve" ? "done" : "todo";
        const updated = await svc.update(
          lockedIssue.id,
          {
            status,
            actorUserId: input.actor.userId,
          },
          tx,
          postCommitActivityPublications,
          postCommitIssueActions,
        );
        if (!updated) throw notFound("Issue not found");

        if (comment) {
          await logActivity(txDb, {
            companyId: updated.companyId,
            actorType: "user",
            actorId: input.actor.userId,
            runId: input.actor.runId ?? null,
            action: "issue.comment_added",
            entityType: "issue",
            entityId: updated.id,
            issueId: updated.id,
            details: {
              commentId: comment.id,
              authorUserId: input.actor.userId,
              source: "stalled_review_decision",
            },
          });
        }
        await logActivity(txDb, {
          companyId: updated.companyId,
          actorType: "user",
          actorId: input.actor.userId,
          runId: input.actor.runId ?? null,
          action: "issue.stalled_review_decided",
          entityType: "issue",
          entityId: updated.id,
          issueId: updated.id,
          details: {
            action: input.action,
            status,
            identifier: updated.identifier,
            commentId: comment?.id ?? null,
            authorUserId: comment ? input.actor.userId : null,
            closedPendingInteractionIds,
            _previous: { status: lockedIssue.status },
          },
        });

        return { issue: updated, comment };
      });
      for (const publication of postCommitActivityPublications) publishActivity(publication);
      await executeIssuePostCommitActions(db, postCommitIssueActions);
      return result;
    },
  };
}
