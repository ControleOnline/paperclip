import { useQuery } from "@tanstack/react-query";
import type { CostByIssue } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { Link } from "@/lib/router";
import { formatTokens, formatDetailedCents } from "@/lib/utils";

const EQUIVALENT_HINT =
  "Usage recorded on each task's runs priced at the provider's standard API rates. Subscription runs are recorded at $0; this shows what the same work would cost on the API. Not a charge.";

export function CostByIssueTable({ rows }: { rows: CostByIssue[] }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">No task usage in this period.</p>;
  const totalEquivalent = rows.reduce((sum, row) => sum + row.equivalentCostCents, 0);
  const totalReal = rows.reduce((sum, row) => sum + row.costCents, 0);
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground" title={EQUIVALENT_HINT}>
        {rows.length} task{rows.length === 1 ? "" : "s"} · API-equivalent {formatDetailedCents(totalEquivalent)} · recorded{" "}
        {formatDetailedCents(totalReal)}. API-equivalent prices subscription usage at standard API rates; it is not a charge.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm" aria-label="Cost by task">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              {["Task", "Status", "Runs", "Tokens in / cached / out", "API-equivalent", "Recorded"].map((label) => (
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
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function CostByIssue({ companyId, from, to }: { companyId: string; from?: string; to?: string }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["costs", companyId, from, to, "by-issue"],
    queryFn: () => costsApi.byIssue(companyId, from || undefined, to || undefined),
  });
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading task costs…</p>;
  if (error) return <p className="text-sm text-destructive">Could not load task costs.</p>;
  return <CostByIssueTable rows={data ?? []} />;
}
