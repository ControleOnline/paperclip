import type { IssueCostSummary } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { formatCents, formatTokens } from "@/lib/utils";
import { timeAgo } from "@/lib/timeAgo";

const BREAKDOWN_HINT =
  "Recorded is the real ledger cost ($0 for subscription runs). API-equivalent prices each run's recorded usage at standard API rates; display only, not a charge.";

function equivalentLabel(cents: number | null): string {
  return cents === null ? "unpriced" : `≈${formatCents(cents)}`;
}

/**
 * Per-agent and per-run cost breakdown of an issue tree, shown under the
 * IssueDetail cost summary. Both sections are collapsed by default.
 */
export function IssueCostBreakdown({ summary }: { summary: IssueCostSummary | null | undefined }) {
  const byAgent = summary?.byAgent ?? [];
  const byRun = summary?.byRun ?? [];
  if (byAgent.length === 0 && byRun.length === 0) return null;
  const totalRuns = summary?.byRunTotalCount ?? byRun.length;
  return (
    <div className="space-y-1" data-testid="issue-cost-breakdown" title={BREAKDOWN_HINT}>
      {byAgent.length > 0 ? (
        <details>
          <summary className="cursor-pointer select-none text-foreground">
            By agent ({byAgent.length})
          </summary>
          <table className="mt-1 w-full text-left" aria-label="Cost by agent">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-0.5 pr-3 font-medium">Agent</th>
                <th className="py-0.5 pr-3 font-medium">Runs</th>
                <th className="py-0.5 pr-3 font-medium">Tokens</th>
                <th className="py-0.5 pr-3 font-medium">Recorded</th>
                <th className="py-0.5 font-medium">API-equivalent</th>
              </tr>
            </thead>
            <tbody>
              {byAgent.map((agent) => (
                <tr key={agent.agentId}>
                  <td className="py-0.5 pr-3">
                    <Link className="underline underline-offset-4" to={`/agents/${agent.agentId}`}>
                      {agent.agentName ?? agent.agentId.slice(0, 8)}
                    </Link>
                  </td>
                  <td className="py-0.5 pr-3">{agent.runCount}</td>
                  <td className="py-0.5 pr-3">{formatTokens(agent.tokens)}</td>
                  <td className="py-0.5 pr-3">{formatCents(agent.costCents)}</td>
                  <td className="py-0.5">
                    {equivalentLabel(agent.equivalentCostCents)}
                    {agent.equivalentUnpricedRunCount > 0 ? ` (+${agent.equivalentUnpricedRunCount} unpriced)` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
      {byRun.length > 0 ? (
        <details>
          <summary className="cursor-pointer select-none text-foreground">
            By run ({totalRuns > byRun.length ? `latest ${byRun.length} of ${totalRuns}` : byRun.length})
          </summary>
          <table className="mt-1 w-full text-left" aria-label="Cost by run">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-0.5 pr-3 font-medium">Run</th>
                <th className="py-0.5 pr-3 font-medium">Agent</th>
                <th className="hidden py-0.5 pr-3 font-medium sm:table-cell">Model</th>
                <th className="py-0.5 pr-3 font-medium">Tokens</th>
                <th className="py-0.5 pr-3 font-medium">Recorded</th>
                <th className="py-0.5 font-medium">API-equivalent</th>
              </tr>
            </thead>
            <tbody>
              {byRun.map((run) => (
                <tr key={run.runId}>
                  <td className="py-0.5 pr-3">
                    <Link className="font-mono underline underline-offset-4" to={`/agents/${run.agentId}/runs/${run.runId}`}>
                      {run.runId.slice(0, 8)}
                    </Link>
                    <span className="ml-1 text-muted-foreground">
                      {run.status.replaceAll("_", " ")}
                      {run.startedAt ? ` · ${timeAgo(run.startedAt)}` : ""}
                    </span>
                  </td>
                  <td className="py-0.5 pr-3">{run.agentName ?? run.agentId.slice(0, 8)}</td>
                  <td className="hidden py-0.5 pr-3 sm:table-cell">{run.model ?? "—"}</td>
                  <td className="py-0.5 pr-3">{formatTokens(run.tokens)}</td>
                  <td className="py-0.5 pr-3">{formatCents(run.costCents)}</td>
                  <td className="py-0.5">{equivalentLabel(run.equivalentCostCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </div>
  );
}
