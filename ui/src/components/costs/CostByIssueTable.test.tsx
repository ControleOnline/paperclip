// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CostByIssue } from "@paperclipai/shared";
import { CostByIssueTable, subscriptionShareForTasks } from "./CostByIssueTable";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "PAP" }, companies: [], selectedCompanyId: "company" }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function row(issueId: string, equivalentCostCents: number, costCents = 0): CostByIssue {
  return {
    issueId, identifier: `PAP-${issueId}`, title: `Task ${issueId}`, status: "done",
    runCount: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5,
    costCents, equivalentCostCents, equivalentUnpricedRunCount: 0,
  };
}

describe("subscriptionShareForTasks", () => {
  const now = new Date("2027-01-01T00:00:00Z");
  const rows = [row("1", 300), row("2", 100)];

  it("allocates only the USD total and lists other currencies separately", () => {
    const share = subscriptionShareForTasks(rows, [
      { currency: "EUR", amountCents: "1000.0000000", estimatedCount: 0 },
      { currency: "USD", amountCents: "20000.0000000", estimatedCount: 0 },
    ], "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z", now);
    expect(share).toEqual({ poolCents: 20_000, allocations: { "1": 15_000, "2": 5_000 }, otherCurrencies: ["EUR"] });
  });

  it("returns nothing without a configured fee and no pool for an open start", () => {
    expect(subscriptionShareForTasks(rows, [], "2026-12-01T00:00:00Z", undefined, now)).toBeNull();
    expect(subscriptionShareForTasks(rows, [{ currency: "USD", amountCents: "100", estimatedCount: 0 }], "", "", now)?.poolCents).toBeNull();
  });
});

describe("CostByIssueTable effective column", () => {
  let container: HTMLDivElement, root: ReturnType<typeof createRoot>, client: QueryClient;
  beforeEach(() => {
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(() => { act(() => root.unmount()); client.clear(); container.remove(); });

  it("shows effective cost as recorded plus the subscription share", async () => {
    await act(async () => root.render(
      <MemoryRouter><QueryClientProvider client={client}>
        <CostByIssueTable
          rows={[row("1", 300, 50), row("2", 100)]}
          subscriptionShare={{ poolCents: 20_000, allocations: { "1": 15_000, "2": 5_000 }, otherCurrencies: [] }}
        />
      </QueryClientProvider></MemoryRouter>,
    ));
    const headers = [...container.querySelectorAll("th")].map((th) => th.textContent);
    expect(headers).toContain("Effective (subscription share)");
    const firstRow = container.querySelectorAll("tbody tr")[0];
    expect(firstRow.textContent).toContain("$150.50");
    expect(firstRow.textContent).toContain("share $150.00");
    expect(container.querySelector('[data-testid="subscription-share-caption"]')?.textContent).toContain("in proportion to their API-equivalent cost");
  });

  it("hides the column when no fee is allocated", async () => {
    await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><CostByIssueTable rows={[row("1", 300)]} /></QueryClientProvider></MemoryRouter>));
    const headers = [...container.querySelectorAll("th")].map((th) => th.textContent);
    expect(headers).not.toContain("Effective (subscription share)");
  });
});
