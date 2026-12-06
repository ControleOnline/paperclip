// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonSchemaForm } from "./JsonSchemaForm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).PointerEvent = MouseEvent;
}
if (typeof Element !== "undefined" && !Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
}
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} };

const listAgents = vi.fn();
vi.mock("../api/agents", () => ({ agentsApi: { list: (companyId: string) => listAgents(companyId) } }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "co-1" }) }));
vi.mock("./SecretBindingPicker", () => ({ SecretBindingPicker: () => null }));

const schema = {
  type: "object" as const,
  properties: {
    deliveryAgent: { type: "string" as const, format: "agent-ref", title: "Delivery agent" },
  },
};

describe("agent-ref fields", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    listAgents.mockResolvedValue([
      { id: "agent-dev", name: "Developer", urlKey: "developer", status: "idle" },
      { id: "agent-mgr", name: "Manager", urlKey: "manager", status: "idle" },
      { id: "agent-old", name: "Retired", urlKey: "retired", status: "terminated" },
    ]);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  async function render(values: Record<string, unknown>, onChange = vi.fn()) {
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <JsonSchemaForm schema={schema} values={values} onChange={onChange} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return root;
  }

  async function openSelect() {
    const trigger = container.querySelector<HTMLElement>('[role="combobox"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  const options = () => Array.from(document.querySelectorAll('[role="option"]'));

  it("lists the company's agents, without terminated ones, and stores the picked agent ID", async () => {
    const onChange = vi.fn();
    const root = await render({}, onChange);
    expect(listAgents).toHaveBeenCalledWith("co-1");
    await openSelect();
    expect(options().map((o) => o.textContent?.trim())).toEqual(["None", "Developer", "Manager"]);
    await act(async () => {
      options().find((o) => o.textContent?.trim() === "Manager")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith({ deliveryAgent: "agent-mgr" });
    await act(async () => root.unmount());
  });

  it("shows a legacy name value as the matching agent", async () => {
    const root = await render({ deliveryAgent: "Developer" });
    expect(container.querySelector('[role="combobox"]')?.textContent).toContain("Developer");
    await act(async () => root.unmount());
  });
});
