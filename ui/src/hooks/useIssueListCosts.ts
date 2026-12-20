import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import type { CostByIssueId } from "@paperclipai/shared";
import { costsApi } from "../api/costs";

/** Ids per request; keeps the query string short and matches the list's
 * initial render page, so a page of rows costs one request. */
export const ISSUE_LIST_COST_CHUNK = 100;

/**
 * All-time cost totals for the rendered rows of a task list, fetched in
 * batches (one request per chunk of ids, never one per row). Returns a map by
 * issue id; rows without usage are absent from the map and render as zero.
 * `loadedIds` holds the ids whose chunk has loaded, so other rows show a
 * placeholder instead of a misleading $0.
 */
export function useIssueListCosts(
  companyId: string | null | undefined,
  issueIds: string[],
  enabled: boolean,
): { costs: Map<string, CostByIssueId>; loadedIds: Set<string>; loaded: boolean; unavailable: boolean } {
  const chunks = useMemo(() => {
    // Keep display order so loading more rows only adds chunks.
    const unique = [...new Set(issueIds)];
    const result: string[][] = [];
    for (let i = 0; i < unique.length; i += ISSUE_LIST_COST_CHUNK) result.push(unique.slice(i, i + ISSUE_LIST_COST_CHUNK));
    return result;
  }, [issueIds]);
  const active = enabled && !!companyId && chunks.length > 0;
  const results = useQueries({
    queries: (active ? chunks : []).map((ids) => ({
      queryKey: ["costs", companyId, "by-issue-ids", ids.join(",")] as const,
      queryFn: () => costsApi.byIssueIds(companyId!, ids),
      staleTime: 30_000,
    })),
  });
  const costs = new Map<string, CostByIssueId>();
  const loadedIds = new Set<string>();
  results.forEach((result, index) => {
    if (!result.isSuccess) return;
    for (const id of chunks[index] ?? []) loadedIds.add(id);
    for (const row of result.data ?? []) costs.set(row.issueId, row);
  });
  return {
    costs,
    loadedIds,
    loaded: active && results.length > 0 && results.every((result) => result.isSuccess),
    // Readers without company cost access get 403; rows show a placeholder.
    unavailable: results.some((result) => result.isError),
  };
}
