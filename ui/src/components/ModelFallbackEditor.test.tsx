// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ModelFallbackEditor, fallbackOptionSecretRefs, readModelFallbackDraft, writeModelFallbackDraft } from "./AgentConfigForm";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

function renderEditor(value: unknown, secrets: Array<{ id: string; name: string }> = []) {
  const onChange = vi.fn();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <ModelFallbackEditor
            value={value}
            onChange={onChange}
            primaryAdapterType="gemini_local"
            primaryModels={[{ id: "gemini-pro", label: "Gemini Pro" }, { id: "gemini-flash", label: "Gemini Flash" }]}
            companyId={null}
            environmentId={null}
            disabledTypes={new Set()}
            nativeRunnerEnabled={false}
            secrets={secrets}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return { container, onChange };
}

function click(container: HTMLElement, label: string) {
  const button = Array.from(container.querySelectorAll("button"))
    .find((element) => element.getAttribute("aria-label") === label || element.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  act(() => button!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

const stored = {
  restoreAfterMinutes: 30,
  options: [
    { model: "gemini-flash" },
    { adapterType: "claude_local", model: "claude-haiku-4-5", adapterConfig: { timeoutSec: 600 } },
  ],
};

describe("ModelFallbackEditor", () => {
  it("shows the stored options in order and the restore minutes", () => {
    const { container } = renderEditor(stored);
    const rows = container.querySelectorAll("[data-testid='model-fallback-option']");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Gemini Flash");
    expect(rows[1]!.textContent).toContain("claude-haiku-4-5");
    expect((container.querySelector("input[aria-label='Return to primary after (min)']") as HTMLInputElement).value).toBe("30");
  });

  it("adds, reorders and removes options without dropping their adapter config", () => {
    const { container, onChange } = renderEditor(stored);
    click(container, "Add fallback model");
    expect(onChange).toHaveBeenLastCalledWith({ ...stored, options: [...stored.options, { adapterType: "gemini_local" }] });
    click(container, "Move fallback 1 down");
    expect(onChange).toHaveBeenLastCalledWith({ ...stored, options: [stored.options[1], stored.options[0]] });
    click(container, "Remove fallback 1");
    expect(onChange).toHaveBeenLastCalledWith({ ...stored, options: [stored.options[1]] });
  });

  it("clears the policy when the last option is removed and no restore time is set", () => {
    const { container, onChange } = renderEditor({ options: [{ model: "gemini-flash" }] });
    expect(container.textContent).not.toContain("No fallback models");
    click(container, "Remove fallback 1");
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it("caps the list at ten options", () => {
    const { container } = renderEditor({ options: Array.from({ length: 10 }, () => ({ model: "gemini-flash" })) });
    const add = Array.from(container.querySelectorAll("button")).find((element) => element.textContent?.includes("Add fallback model"));
    expect(add?.disabled).toBe(true);
  });
});

describe("model fallback draft", () => {
  it("ignores malformed values and drops empty option fields", () => {
    expect(readModelFallbackDraft(null)).toEqual({ options: [] });
    expect(readModelFallbackDraft({ options: "bad" })).toEqual({ options: [] });
    expect(writeModelFallbackDraft({ options: [{ adapterType: "codex_local", model: "" }] }))
      .toEqual({ options: [{ adapterType: "codex_local" }] });
    expect(writeModelFallbackDraft({ options: [] })).toBeUndefined();
  });
});

describe("fallback option secrets (#84)", () => {
  const option = {
    adapterType: "claude_local",
    model: "anthropic/claude-haiku-4.5",
    adapterConfig: { env: {
      ANTHROPIC_BASE_URL: { type: "plain", value: "https://openrouter.ai/api" },
      ANTHROPIC_AUTH_TOKEN: { type: "secret_ref", secretId: "sec-1", version: "latest" },
      OTHER: { type: "secret_ref", secretId: "sec-unknown" },
    } },
  };

  it("lists the env keys that read a secret, by secret name", () => {
    expect(fallbackOptionSecretRefs(option, [{ id: "sec-1", name: "OPENROUTER_API_KEY" }])).toEqual([
      { envKey: "ANTHROPIC_AUTH_TOKEN", secretId: "sec-1", secretName: "OPENROUTER_API_KEY" },
      { envKey: "OTHER", secretId: "sec-unknown", secretName: "sec-unknown" },
    ]);
    expect(fallbackOptionSecretRefs({ model: "x" }, [])).toEqual([]);
  });

  it("shows the secrets under the option", () => {
    renderEditor({ options: [option] }, [{ id: "sec-1", name: "OPENROUTER_API_KEY" }]);
    expect(document.querySelector('[data-testid="model-fallback-option-secrets"]')?.textContent)
      .toBe("Secrets: ANTHROPIC_AUTH_TOKEN → OPENROUTER_API_KEY, OTHER → sec-unknown");
  });
});
