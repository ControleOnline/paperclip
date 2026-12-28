import type { CostByIssueId } from "@paperclipai/shared";
import { formatCents, formatTokens } from "../lib/utils";

// Cost column cell of the task list (recorded · API-equivalent, plus tokens).

/** Compact "recorded · ≈API-equivalent" label for the task list. */
export function formatIssueListCost(cost: Pick<CostByIssueId, "costCents" | "equivalentCostCents">): string {
  return `${formatCents(cost.costCents)} · ≈${formatCents(cost.equivalentCostCents)}`;
}

export function formatIssueListTokens(cost: Pick<CostByIssueId, "inputTokens" | "cachedInputTokens" | "outputTokens">): string {
  return `${formatTokens(cost.inputTokens + cost.cachedInputTokens + cost.outputTokens)} tok`;
}

const ISSUE_LIST_COST_HINT =
  "Recorded cost · API-equivalent (≈). Recorded is the real ledger cost ($0 for subscription runs); API-equivalent prices the runs' usage at standard API rates and is not a charge. All time, this task's own runs.";

export function IssueCostCell({
  cost,
  unavailable = false,
  loading = false,
}: {
  /** undefined when the task has no usage (renders as zero) */
  cost: CostByIssueId | null | undefined;
  unavailable?: boolean;
  /** Totals not loaded yet: show a placeholder, never a $0 that reads as no spend. */
  loading?: boolean;
}) {
  if (unavailable) {
    return <span className="min-w-0 truncate text-right text-xs text-muted-foreground" title="Cost unavailable">—</span>;
  }
  if (loading) {
    return (
      <span className="min-w-0 truncate text-right text-xs text-muted-foreground" title="Loading cost" aria-busy="true"
        data-testid="issue-cost-cell-loading">…</span>
    );
  }
  const value = cost ?? { costCents: 0, equivalentCostCents: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0 };
  const unpriced = cost?.equivalentUnpricedRunCount ?? 0;
  return (
    <span
      className="flex min-w-0 flex-col items-end text-right leading-tight"
      title={unpriced > 0 ? `${ISSUE_LIST_COST_HINT} ${unpriced} run${unpriced === 1 ? "" : "s"} unpriced.` : ISSUE_LIST_COST_HINT}
      data-testid="issue-cost-cell"
    >
      <span className="max-w-full truncate font-mono text-(length:--text-micro) text-foreground">{formatIssueListCost(value)}</span>
      <span className="max-w-full truncate font-mono text-(length:--text-nano) text-muted-foreground">{formatIssueListTokens(value)}</span>
    </span>
  );
}
