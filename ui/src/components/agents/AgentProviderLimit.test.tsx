// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProviderLimit } from "@paperclipai/shared";
import { AgentModelStatus, AgentProviderLimitBadge, TaskAgentProviderLimitNotice } from "./AgentProviderLimit";

const roots: Root[] = [];
const start = Date.parse("2026-12-06T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

function limit(patch: Partial<AgentProviderLimit> = {}): AgentProviderLimit {
  return {
    kind: "provider_limit",
    resetAt: new Date(start + (3 * 60 + 12) * 60_000).toISOString(),
    reported: true,
    category: "quota_exhausted",
    since: new Date(start - 60_000).toISOString(),
    activeModel: null,
    primaryModel: null,
    reason: null,
    ...patch,
  };
}

describe("AgentProviderLimitBadge", () => {
  it("counts down to the reset and disappears when the limit ends", () => {
    const container = render(
      <AgentProviderLimitBadge agent={{ name: "QA", providerLimit: limit({ resetAt: new Date(start + 90_000).toISOString() }) }} />,
    );
    expect(container.textContent).toBe("Back in 2m");
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(container.textContent).toBe("Back in 59s");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(container.querySelector("[data-testid='agent-provider-limit']")).toBeNull();
  });

  it("shows a fallback model next to the agent but not next to its tasks", () => {
    const agent = {
      name: "QA",
      providerLimit: limit({ kind: "model_fallback", category: "model_fallback", activeModel: "gemini_local/flash", primaryModel: "gemini_local/pro" }),
    };
    expect(render(<AgentProviderLimitBadge agent={agent} />).textContent).toBe("Fallback · primary in 3h12m");
    expect(render(<AgentProviderLimitBadge agent={agent} blockingOnly />).textContent).toBe("");
  });

  it("names a weekly limit's reset date instead of a countdown of days (#88)", () => {
    const resetAt = new Date(start + 5 * 24 * 60 * 60_000).toISOString();
    const agent = { name: "QA", providerLimit: limit({ resetAt }) };
    const badge = render(<AgentProviderLimitBadge agent={agent} />);
    expect(badge.textContent).toMatch(/^Weekly limit until /);
    expect(badge.textContent).toContain(new Date(resetAt).toLocaleString(undefined, { month: "short", day: "numeric" }));
    expect(render(<TaskAgentProviderLimitNotice agent={agent} taskStatus="todo" />).textContent)
      .toContain("QA reached its weekly provider usage limit.");
  });

  it("renders nothing without a limit", () => {
    expect(render(<AgentProviderLimitBadge agent={{ name: "QA", providerLimit: null }} />).textContent).toBe("");
  });
});

describe("TaskAgentProviderLimitNotice", () => {
  it("tells an open task when its agent works again", () => {
    const container = render(<TaskAgentProviderLimitNotice agent={{ name: "QA", providerLimit: limit() }} taskStatus="todo" />);
    expect(container.textContent).toContain("QA reached its provider usage limit. Work on this task resumes in 3h12m");
  });

  it("stays hidden on finished tasks", () => {
    const container = render(<TaskAgentProviderLimitNotice agent={{ name: "QA", providerLimit: limit() }} taskStatus="done" />);
    expect(container.textContent).toBe("");
  });
});

describe("AgentModelStatus", () => {
  it("shows the model in use and why it is a fallback", () => {
    const container = render(
      <AgentModelStatus
        agent={{
          name: "QA",
          adapterType: "gemini_local",
          adapterConfig: { model: "flash" },
          providerLimit: limit({ kind: "model_fallback", category: "model_fallback", activeModel: "gemini_local/flash", primaryModel: "gemini_local/pro" }),
        }}
      />,
    );
    expect(container.textContent).toContain("Model in use: gemini_local/flash");
    expect(container.textContent).toContain("Fallback · primary in 3h12m");
    expect(container.textContent).toContain("returns to gemini_local/pro");
  });

  it("shows the configured model when the agent is on its primary model", () => {
    const container = render(
      <AgentModelStatus agent={{ name: "QA", adapterType: "claude_local", adapterConfig: { model: "claude-opus" }, providerLimit: null }} />,
    );
    expect(container.textContent).toBe("Model in use: claude_local/claude-opus");
  });
});
