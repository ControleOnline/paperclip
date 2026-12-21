import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { allocateSubscriptionCost, type CostByIssue, type SubscriptionCostReport } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { Link } from "@/lib/router";
import { formatTokens, formatDetailedCents } from "@/lib/utils";

const EQUIVALENT_HINT =
  "Usage recorded on each task's runs priced at the provider's standard API rates. Subscription runs are recorded at $0; this shows what the same work would cost on the API. Not a charge.";

export type SubscriptionMonthlyTotals = SubscriptionCostReport["monthlyTotals"];

export interface SubscriptionShareView {
  /** USD fee prorated to the period, whole cents; null when the period has an open start. */
  poolCents: number | null;
  allocations: Record<string, number>;
  /** Currencies with a configured fee that are not allocated (only USD is). */
  otherCurrencies: string[];
}

/**
 * Allocate the visible subscription fee across the listed tasks by their
 * API-equivalent cost. Only the USD monthly total is allocated: task usage is
 * priced in USD and converting other currencies would need an exchange rate we
 * do not have, so non-USD fees are reported separately as not included.
 * `monthlyTotals` comes from the subscription report, which already hides fees
 * the viewer may not see, so no private fee enters this calculation.
 */
export function subscriptionShareForTasks(
  rows: CostByIssue[],
  monthlyTotals: SubscriptionMonthlyTotals | undefined,
  from: string | undefined,
  to: string | undefined,
  now?: Date,
): SubscriptionShareView | null {
  if (!monthlyTotals?.length) return null;
  const usd = monthlyTotals.find((total) => total.currency === "USD");
  const otherCurrencies = monthlyTotals.filter((total) => total.currency !== "USD").map((total) => total.currency);
  if (!usd) return { poolCents: null, allocations: {}, otherCurrencies };
  const result = allocateSubscriptionCost({
    monthlyCents: usd.amountCents,
    periodStart: from || null,
    periodEnd: to || null,
    shares: rows.map((row) => ({ id: row.issueId, weightCents: row.equivalentCostCents })),
    now,
  });
  return { poolCents: result.poolCents, allocations: result.allocations, otherCurrencies };
}

const SHARE_HINT =
  "Effective cost = recorded cost + this task's share of the subscription fee. The USD monthly fee is prorated to the selected period by calendar days (up to today) and split across the listed tasks in proportion to their API-equivalent cost. An estimate, not a charge.";

export function CostByIssueTable({
  rows,
  subscriptionShare = null,
}: {
  rows: CostByIssue[];
  subscriptionShare?: SubscriptionShareView | null;
}) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">No task usage in this period.</p>;
  const totalEquivalent = rows.reduce((sum, row) => sum + row.equivalentCostCents, 0);
  const totalReal = rows.reduce((sum, row) => sum + row.costCents, 0);
  const showShare = subscriptionShare != null && subscriptionShare.poolCents != null;
  const headers = ["Task", "Status", "Runs", "Tokens in / cached / out", "API-equivalent", "Recorded"];
  if (showShare) headers.push("Effective (subscription share)");
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground" title={EQUIVALENT_HINT}>
        {rows.length} task{rows.length === 1 ? "" : "s"} · API-equivalent {formatDetailedCents(totalEquivalent)} · recorded{" "}
        {formatDetailedCents(totalReal)}. API-equivalent prices subscription usage at standard API rates; it is not a charge.
      </p>
      {subscriptionShare ? (
        <p className="text-xs text-muted-foreground" data-testid="subscription-share-caption" title={SHARE_HINT}>
          {subscriptionShare.poolCents == null
            ? "Select a bounded period to split the subscription fee across tasks."
            : <>Subscription share: the USD monthly fee prorated to this period ({formatDetailedCents(subscriptionShare.poolCents)}) is split across these tasks in proportion to their API-equivalent cost. Effective = recorded + share.</>}
          {subscriptionShare.otherCurrencies.length > 0
            ? ` Fees in ${subscriptionShare.otherCurrencies.join(", ")} are not included.`
            : null}
        </p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full text-sm" aria-label="Cost by task">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              {headers.map((label) => (
                <th key={label} className="px-3 py-2 text-left font-medium">{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.issueId} className="border-b border-border last:border-0">
                <td className="px-3 py-3">
                  <Link className="underline underline-offset-4" to={`/issues/${row.identifier ?? row.issueId}`}>
                    {row.identifier ?? "Task"}
                  </Link>{" "}
                  <span className="text-muted-foreground">{row.title}</span>
                </td>
                <td className="px-3 py-3">{row.status.replaceAll("_", " ")}</td>
                <td className="px-3 py-3 font-mono">{row.runCount}</td>
                <td className="whitespace-nowrap px-3 py-3 font-mono">
                  {formatTokens(row.inputTokens)} / {formatTokens(row.cachedInputTokens)} / {formatTokens(row.outputTokens)}
                </td>
                <td className="px-3 py-3 font-mono" title={EQUIVALENT_HINT}>
                  {formatDetailedCents(row.equivalentCostCents)}
                  {row.equivalentUnpricedRunCount > 0 ? (
                    <div className="text-xs text-muted-foreground">
                      +{row.equivalentUnpricedRunCount} run{row.equivalentUnpricedRunCount === 1 ? "" : "s"} unpriced
                    </div>
                  ) : null}
                </td>
                <td className="px-3 py-3 font-mono">{formatDetailedCents(row.costCents)}</td>
                {showShare ? (
                  <td className="px-3 py-3 font-mono" title={SHARE_HINT}>
                    {formatDetailedCents(row.costCents + (subscriptionShare?.allocations[row.issueId] ?? 0))}
                    <div className="text-xs text-muted-foreground">
                      share {formatDetailedCents(subscriptionShare?.allocations[row.issueId] ?? 0)}
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function CostByIssue({
  companyId,
  from,
  to,
  subscriptionMonthlyTotals,
}: {
  companyId: string;
  from?: string;
  to?: string;
  /** From the subscription report the page already loads (viewer-filtered). */
  subscriptionMonthlyTotals?: SubscriptionMonthlyTotals;
}) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["costs", companyId, from, to, "by-issue"],
    queryFn: () => costsApi.byIssue(companyId, from || undefined, to || undefined),
  });
  const share = useMemo(
    () => subscriptionShareForTasks(data ?? [], subscriptionMonthlyTotals, from, to),
    [data, subscriptionMonthlyTotals, from, to],
  );
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading task costs…</p>;
  if (error) return <p className="text-sm text-destructive">Could not load task costs.</p>;
  return <CostByIssueTable rows={data ?? []} subscriptionShare={share} />;
}
