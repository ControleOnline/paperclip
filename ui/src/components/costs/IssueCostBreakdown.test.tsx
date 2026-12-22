// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueCostSummary } from "@paperclipai/shared";
import { IssueCostBreakdown } from "./IssueCostBreakdown";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "PAP" }, companies: [], selectedCompanyId: "company" }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function summary(overrides: Partial<IssueCostSummary> = {}): IssueCostSummary {
  return {
    issueId: "issue-1", issueCount: 1, includeDescendants: true, costCents: 40,
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 2, runtimeMs: 0,
    byAgent: [{
      agentId: "agent-1", agentName: "Alpha", runCount: 2, inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0,
      tokens: 1_000_000, costCents: 40, equivalentCostCents: 100, equivalentUnpricedRunCount: 1,
    }],
    byRun: [
      {
        runId: "run-aaaa-1111", agentId: "agent-1", agentName: "Alpha", startedAt: "2026-04-10T10:00:00.000Z",
        status: "succeeded", model: "claude-haiku-4-5", inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0,
        tokens: 1_000_000, costCents: 40, equivalentCostCents: 100,
      },
      {
        runId: "run-bbbb-2222", agentId: "agent-1", agentName: "Alpha", startedAt: null,
        status: "failed", model: "mystery", inputTokens: 10, cachedInputTokens: 0, outputTokens: 0,
        tokens: 10, costCents: 0, equivalentCostCents: null,
      },
    ],
    byRunTotalCount: 60,
    ...overrides,
  };
}

describe("IssueCostBreakdown", () => {
  let container: HTMLDivElement, root: ReturnType<typeof createRoot>;
  beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  async function render(value: IssueCostSummary | undefined) {
    await act(async () => root.render(<MemoryRouter initialEntries={["/PAP/issues/PAP-1"]}><IssueCostBreakdown summary={value} /></MemoryRouter>));
  }

  it("renders collapsible agent and run breakdowns with run links", async () => {
    await render(summary());
    const sections = [...container.querySelectorAll("details")];
    expect(sections).toHaveLength(2);
    expect(sections.every((section) => !section.open)).toBe(true);
    expect(sections[0].querySelector("summary")?.textContent).toBe("By agent (1)");
    expect(sections[1].querySelector("summary")?.textContent).toBe("By run (latest 2 of 60)");
    expect(sections[0].textContent).toContain("≈$1.00 (+1 unpriced)");
    const runLinks = [...sections[1].querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(runLinks).toHaveLength(2);
    expect(runLinks[0]).toMatch(/\/agents\/agent-1\/runs\/run-aaaa-1111$/);
    expect(runLinks[1]).toMatch(/\/agents\/agent-1\/runs\/run-bbbb-2222$/);
    expect(sections[1].textContent).toContain("unpriced");
  });

  it("renders nothing without breakdown data", async () => {
    await render(summary({ byAgent: [], byRun: [] }));
    expect(container.innerHTML).toBe("");
    await render(undefined);
    expect(container.innerHTML).toBe("");
  });
});
