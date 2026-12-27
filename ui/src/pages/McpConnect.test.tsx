// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { AssistantConnectionsPage, McpConnectPage, McpDevicePage } from "./McpConnect";
import { i18n } from "@/i18n";
import { isBlockedFromReplay } from "@/lib/analytics/replay-recording.test-utils";

const route = vi.hoisted(() => ({ id: "request-one", companyId: null as string | null, unavailable: false, canWrite: true, requestedWrite: true, requestedConfigure: false, agentConnection: false, requiresSignIn: false, clientName: "Assistant", clientOrigin: null as string | null, setupUrl: "https://my.paperclip.app/orgs/new", reverseCompanies: false, hideFirst: false, connections: [] as unknown[] }));
vi.mock("@/lib/router", () => ({
  useParams: () => ({ id: route.id }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@/components/CompanyPatternIcon", () => ({
  CompanyPatternIcon: ({ companyName, logoUrl }: { companyName: string; logoUrl?: string | null }) => <img alt={`${companyName} logo`} src={logoUrl ?? undefined} />,
}));
vi.mock("../api/client", () => ({ api: {
  get: vi.fn(async (path: string) => path === "/mcp/connections" ? route.connections : ({
    id: route.id, clientName: route.clientName, clientOrigin: route.clientOrigin, redirectOrigin: "https://assistant.example.test",
    requestedWrite: route.requestedWrite, requestedConfigure: route.requestedConfigure, agentConnection: route.agentConnection, offlineAccess: true, requiresSignIn: route.requiresSignIn, requestedCompanyId: route.companyId,
    companies: route.unavailable ? [] : [
      { id: route.companyId ?? "company-one", name: "Acme Research", logoUrl: "/api/assets/acme-logo/content", canWrite: route.canWrite },
      ...(!route.companyId ? [{ id: "company-two", name: "Design Partners", logoUrl: null, canWrite: true }] : []),
    ].filter(item => !route.hideFirst || item.id !== "company-one").sort((a, b) => route.reverseCompanies ? b.id.localeCompare(a.id) : a.id.localeCompare(b.id)), setupUrl: route.setupUrl,
  })),
  post: vi.fn(() => new Promise(() => {})),
  delete: vi.fn(async () => null),
} }));

beforeEach(() => {
  Object.assign(route, { id: "request-one", companyId: null, unavailable: false, canWrite: true, requestedWrite: true, requestedConfigure: false, agentConnection: false, requiresSignIn: false, clientName: "Assistant", clientOrigin: null, setupUrl: "https://my.paperclip.app/orgs/new", reverseCompanies: false, hideFirst: false, connections: [] });
  vi.clearAllMocks();
});

function setup(device = false, agentPairingOnly = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = () => flushSync(() => root.render(<QueryClientProvider client={client}>{device ? <McpDevicePage initialCode="MIST-YPED" /> : <McpConnectPage agentPairingOnly={agentPairingOnly} />}</QueryClientProvider>));
  render();
  return {
    client, container, render,
    connect: () => container.querySelector('[data-testid="mcp-connect"]') as HTMLButtonElement,
    checkbox: () => container.querySelector('#mcp-allow-writes') as HTMLButtonElement,
    company: (id: string) => container.querySelector(`[data-company-id="${id}"]`) as HTMLButtonElement | null,
    count: () => container.querySelector('[data-testid="mcp-selected-count"]')?.textContent,
    button: (text: string) => Array.from(container.querySelectorAll("button")).find(item => item.textContent === text),
    cleanup: () => { flushSync(() => root.unmount()); container.remove(); client.clear(); },
  };
}

it("blocks the device code being confirmed from session replay", async () => {
  const page = setup(true);
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain("Confirm this matches the code shown by your assistant"));
    expect(isBlockedFromReplay("MIST-YPED", page.container)).toBe(true);
  } finally { page.cleanup(); }
});

it("lets a person correct an invalid device code without reloading", async () => {
  vi.mocked(api.get).mockRejectedValueOnce(new Error("Invalid code"));
  const page = setup(true);
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain("Invalid code"));
    const edit = Array.from(page.container.querySelectorAll("button")).find(item => item.textContent === "Enter a different code")!;
    flushSync(() => edit.click());
    expect(page.container.querySelector<HTMLInputElement>("#device-code")?.value).toBe("MIST-YPED");
    expect(page.container.querySelector("form")).not.toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  } finally { page.cleanup(); }
});

it("renders the device code flow in Brazilian Portuguese", async () => {
  await i18n.changeLanguage("pt-BR");
  vi.mocked(api.get).mockRejectedValueOnce(new Error("Invalid code"));
  const page = setup(true);
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain("Não foi possível carregar esta solicitação de conexão."));
    // The untranslated server reason stays out of the pt-BR screen.
    expect(page.container.textContent).not.toContain("Invalid code");
    flushSync(() => page.button("Digitar outro código")!.click());
    expect(page.container.querySelector("h1")?.textContent).toBe("Conectar seu assistente ao Paperclip");
    expect(page.container.querySelector('label[for="device-code"]')?.textContent).toBe("Digite o código mostrado pelo seu assistente");
    expect(page.container.querySelector('button[type="submit"]')?.textContent).toBe("Continuar");
  } finally { page.cleanup(); await i18n.changeLanguage("en"); }
});

it.each([false, true])("lets Dot use the operator pairing capability without signing into a board account (dedicated=%s)", async dedicated => {
  Object.assign(route, { agentConnection: true, requiresSignIn: true });
  vi.mocked(api.post).mockImplementationOnce(async () => ({ company: { id: "company-one", name: "Dot Test Drive" }, agent: { id: "agent-one", name: "Dot" }, permissions: "Assigned work only", accessDuration: "Ongoing until revoked", pairingExpiresAt: new Date(Date.now() + 60000).toISOString() }) as never);
  const page = setup(false, dedicated);
  try {
    await vi.waitFor(() => expect(page.container.querySelector("#dot-pairing-code")).not.toBeNull());
    const input = page.container.querySelector<HTMLInputElement>("#dot-pairing-code")!;
    expect(input.type).toBe("password");
    const connect = Array.from(page.container.querySelectorAll("button")).find(button => button.textContent === "Allow agent connection")!;
    expect(connect.disabled).toBe(true);
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "x".repeat(32));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => expect(page.container.textContent).toContain("Dot Test Drive"));
    expect(page.container.textContent).toContain("Assigned work only");
    expect(page.container.textContent).toContain("Ongoing until revoked");
    expect(connect.disabled).toBe(false);
    flushSync(() => connect.click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith(`${dedicated ? "/dot-mcp" : "/mcp"}/requests/request-one/dot-pairing`, { pairingCode: "x".repeat(32) }));
  } finally { page.cleanup(); }
});

it("keeps approval disabled while replacing a code and ignores an older preview response", async () => {
  Object.assign(route, { agentConnection: true, requiresSignIn: true });
  let resolveOld!: (value: unknown) => void;
  let resolveCurrent!: (value: unknown) => void;
  vi.mocked(api.post).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }) as never)
    .mockImplementationOnce(() => new Promise(resolve => { resolveCurrent = resolve; }) as never);
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.querySelector("#dot-pairing-code")).not.toBeNull());
    const input = page.container.querySelector<HTMLInputElement>("#dot-pairing-code")!;
    const connect = Array.from(page.container.querySelectorAll("button")).find(button => button.textContent === "Allow agent connection")!;
    const enter = (value: string) => flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    enter("x".repeat(32));
    await vi.waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    enter("y".repeat(32));
    expect(connect.disabled).toBe(true);
    await vi.waitFor(() => expect(resolveCurrent).toBeTypeOf("function"));
    resolveCurrent({ company: { id: "current", name: "Current company" }, agent: { id: "agent", name: "Dot" }, permissions: "Assigned work", accessDuration: "Until revoked" });
    await vi.waitFor(() => expect(connect.disabled).toBe(false));
    resolveOld({ company: { id: "old", name: "Old company" }, agent: { id: "other", name: "Other agent" }, permissions: "Other work", accessDuration: "Until revoked" });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(page.container.textContent).toContain("Current company");
    expect(page.container.textContent).not.toContain("Old company");
    enter("");
    expect(connect.disabled).toBe(true);
    expect(page.container.textContent).not.toContain("Current company");
  } finally { page.cleanup(); }
});

it("does not offer Dot pairing-code approval on a personal connection", async () => {
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.querySelector("h1")).not.toBeNull());
    expect(page.container.querySelector("#dot-pairing-code")).toBeNull();
  } finally { page.cleanup(); }
});

it("identifies the receiving app and registered callback origin before approval", async () => {
  route.companyId = "company-one";
  route.clientName = "Claude";
  route.clientOrigin = "https://claude.ai";
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.querySelector("h1")?.textContent).toBe("Connect Claude to Paperclip"));
    expect(page.container.textContent).toContain("https://claude.ai");
    expect(page.container.textContent).toContain("https://assistant.example.test");
    expect(page.container.querySelector('img[src^="https://assistant.example.test"]')).toBeNull();
    expect(page.container.textContent).not.toContain("Access for");
    expect(page.container.querySelector('img[src="/brands/claude-color.svg"]')).not.toBeNull();
    expect(page.container.querySelector('a[href="https://my.paperclip.app/orgs/new"]')).toBeNull();
    expect(page.connect().disabled).toBe(false);
    // Registration metadata is text, never an executable link or verified-app badge.
    expect(page.container.querySelector('a[href="https://assistant.example.test"]')).toBeNull();
  } finally { page.cleanup(); }
});

it("starts with no organization checked and connects exactly the checked ones", async () => {
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    // No main-organization radio and no "all other organizations" switch.
    expect(page.container.querySelector('input[type="radio"]')).toBeNull();
    expect(page.container.querySelector("#mcp-all-companies")).toBeNull();
    expect(page.company("company-one")!.getAttribute("aria-checked")).toBe("false");
    expect(page.company("company-two")!.getAttribute("aria-checked")).toBe("false");
    expect(page.count()).toBe("0 of 2");
    expect(page.connect().disabled).toBe(true);
    expect(page.connect().textContent).toBe("Connect organizations");
    expect(page.container.textContent).toContain("Check at least one organization");
    flushSync(() => page.company("company-two")!.click());
    expect(page.count()).toBe("1 of 2");
    expect(page.connect().disabled).toBe(false);
    expect(page.connect().textContent).toBe("Connect 1 organization");
    expect(page.container.textContent).not.toContain("Check at least one organization");
    flushSync(() => page.button("Select all")!.click());
    expect(page.count()).toBe("2 of 2");
    expect(page.connect().textContent).toBe("Connect 2 organizations");
    expect(page.button("Select all")!.disabled).toBe(true);
    flushSync(() => page.connect().click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith("/mcp/requests/request-one/consent", { decision: "approve", companyIds: ["company-one", "company-two"], allowWrites: true, allowConfiguration: false }));
  } finally { page.cleanup(); }
});

it("checks the only organization of a person with one, and lets it be unchecked", async () => {
  route.hideFirst = true;
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-two")?.getAttribute("aria-checked")).toBe("true"));
    expect(page.button("Select all")).toBeUndefined();
    expect(page.count()).toBe("1 of 1");
    flushSync(() => page.company("company-two")!.click());
    expect(page.connect().disabled).toBe(true);
    expect(page.container.textContent).toContain("Check at least one organization");
  } finally { page.cleanup(); }
});

it("keeps a requested organization checked and fixed", async () => {
  route.companyId = "company-one";
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")?.getAttribute("aria-checked")).toBe("true"));
    expect(page.company("company-one")!.disabled).toBe(true);
    expect(page.button("Select all")).toBeUndefined();
    expect(page.connect().textContent).toBe("Connect 1 organization");
  } finally { page.cleanup(); }
});

it("marks read-only organizations and offers edits only where a checked role permits", async () => {
  route.canWrite = false;
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    const rows = Array.from(page.container.querySelectorAll("label")).filter(label => label.querySelector("[data-company-id]"));
    expect(rows.find(row => row.textContent?.includes("Acme Research"))?.textContent).toContain("Read only");
    expect(rows.find(row => row.textContent?.includes("Design Partners"))?.textContent).not.toContain("Read only");
    expect(page.container.textContent).toContain("Edit the data of the checked organizations");
    flushSync(() => page.company("company-one")!.click());
    expect(page.checkbox().disabled).toBe(true);
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    expect(page.container.textContent).toContain("Your role in the checked organizations is read-only.");
    flushSync(() => page.company("company-two")!.click());
    expect(page.checkbox().disabled).toBe(false);
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
  } finally { page.cleanup(); }
});

it("keeps the help text behind the help button", async () => {
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    const help = page.container.querySelector('button[aria-label="Help"]') as HTMLButtonElement;
    expect(help.getAttribute("aria-expanded")).toBe("false");
    expect(page.container.textContent).not.toContain("Only the organizations you check are shared");
    flushSync(() => help.click());
    expect(help.getAttribute("aria-expanded")).toBe("true");
    expect(page.container.textContent).toContain("Only the organizations you check are shared");
  } finally { page.cleanup(); }
});

it("renders the consent copy in Brazilian Portuguese", async () => {
  await i18n.changeLanguage("pt-BR");
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    expect(page.count()).toBe("0 de 2");
    expect(page.connect().textContent).toBe("Conectar organizações");
    expect(page.container.textContent).toContain("Marque pelo menos uma organização");
    expect(page.container.textContent).toContain("Editar os dados das organizações marcadas");
    flushSync(() => page.button("Selecionar todas")!.click());
    expect(page.connect().textContent).toBe("Conectar 2 organizações");
    flushSync(() => page.company("company-one")!.click());
    expect(page.connect().textContent).toBe("Conectar 1 organização");
  } finally { page.cleanup(); await i18n.changeLanguage("en"); }
});

it("defaults eligible writes on and preserves opt-out across selection changes and refetch", async () => {
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    flushSync(() => page.company("company-one")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
    expect(api.post).not.toHaveBeenCalled();
    expect(page.container.querySelector("h1")?.textContent).toBe("Connect your assistant to Paperclip");
    flushSync(() => page.checkbox().click());
    flushSync(() => page.company("company-two")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    flushSync(() => page.company("company-two")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    await page.client.invalidateQueries({ queryKey: ["mcp-request", route.id] });
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    expect(page.company("company-one")!.getAttribute("aria-checked")).toBe("true");
    flushSync(() => page.connect().click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith("/mcp/requests/request-one/consent", { decision: "approve", companyIds: ["company-one"], allowWrites: false, allowConfiguration: false }));
    route.id = "request-two";
    page.render();
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    expect(page.company("company-one")!.getAttribute("aria-checked")).toBe("false");
    flushSync(() => page.company("company-one")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
  } finally { page.cleanup(); }
});

it("keeps hosted organization identity fixed and defaults each new request to eligible write access", async () => {
  route.companyId = "company-one";
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain("Acme Research"));
    expect(page.container.querySelector('input[type="radio"]')).toBeNull();
    expect(page.container.querySelector('img[alt="Acme Research logo"]')?.getAttribute("src")).toBe("/api/assets/acme-logo/content");
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
    flushSync(() => page.checkbox().click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    route.id = "hosted-two";
    route.companyId = "company-two";
    page.render();
    await vi.waitFor(() => expect(page.container.textContent).toContain("Acme Research"));
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
    route.canWrite = false;
    await page.client.invalidateQueries({ queryKey: ["mcp-request", route.id] });
    await vi.waitFor(() => expect(page.checkbox().disabled).toBe(true));
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    // Losing membership never turns a fixed hosted organization into a picker.
    route.unavailable = true;
    await page.client.invalidateQueries({ queryKey: ["mcp-request", route.id] });
    await vi.waitFor(() => expect(page.container.textContent).toContain("selected organization is no longer available"));
    expect(page.container.querySelector('input[type="radio"]')).toBeNull();
    expect(page.container.querySelector("[data-company-id]")).toBeNull();
    expect(page.connect().disabled).toBe(true);
    expect(Array.from(page.container.querySelectorAll("button")).find(item => item.textContent === "Cancel")!.disabled).toBe(false);
  } finally { page.cleanup(); }
});

it.each([
  { requestedWrite: true, canWrite: true, allowWrites: true },
  { requestedWrite: true, canWrite: false, allowWrites: false },
  { requestedWrite: false, canWrite: true, allowWrites: false },
])("submits only allowed requested access: %j", async ({ requestedWrite, canWrite, allowWrites }) => {
  Object.assign(route, { companyId: "company-one", requestedWrite, canWrite });
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain("Acme Research"));
    if (requestedWrite) {
      expect(page.checkbox().getAttribute("aria-checked")).toBe(String(allowWrites));
      expect(page.checkbox().disabled).toBe(!canWrite);
    } else expect(page.checkbox()).toBeNull();
    flushSync(() => page.connect().click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith("/mcp/requests/request-one/consent", { decision: "approve", companyIds: ["company-one"], allowWrites, allowConfiguration: false }));
  } finally { page.cleanup(); }
});

it("pins the checked organizations across refetches and never falls back after one disappears", async () => {
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    flushSync(() => page.company("company-one")!.click());
    route.reverseCompanies = true;
    await page.client.invalidateQueries({ queryKey: ["mcp-request", route.id] });
    await vi.waitFor(() => expect(page.container.querySelector("[data-company-id]")?.getAttribute("data-company-id")).toBe("company-two"));
    expect(page.company("company-one")!.getAttribute("aria-checked")).toBe("true");
    expect(page.company("company-two")!.getAttribute("aria-checked")).toBe("false");
    route.hideFirst = true;
    await page.client.invalidateQueries({ queryKey: ["mcp-request", route.id] });
    await vi.waitFor(() => expect(page.connect().disabled).toBe(true));
    expect(page.company("company-two")!.getAttribute("aria-checked")).toBe("false");
    expect(page.checkbox().getAttribute("aria-checked")).toBe("false");
    expect(page.container.textContent).not.toContain("Create a hosted organization");
    expect(api.post).not.toHaveBeenCalled();
  } finally { page.cleanup(); }
});

it("denies without granting default work or configuration access", async () => {
  route.requestedConfigure = true;
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    flushSync(() => page.company("company-one")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
    flushSync(() => Array.from(page.container.querySelectorAll("button")).find(button => button.textContent === "Cancel")!.click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith("/mcp/requests/request-one/consent", { decision: "deny", allowWrites: false, allowConfiguration: false }));
  } finally { page.cleanup(); }
});

it.each([false, true])("explains Dot agent consent and requires an operator in both browser and device flows (device=%s)", async device => {
  Object.assign(route, { companyId: "company-one", agentConnection: true, canWrite: false });
  const page = setup(device);
  const connect = () => Array.from(page.container.querySelectorAll("button")).find(button => button.textContent === "Connect Dot agent")!;
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain("Connect Dot as a Paperclip agent"));
    expect(page.container.textContent).not.toContain("Read all of your Paperclip data");
    expect(page.checkbox()).toBeNull();
    expect(connect().disabled).toBe(true);
    route.canWrite = true;
    await page.client.invalidateQueries({ queryKey: [device ? "mcp-device" : "mcp-request", device ? "MIST-YPED" : route.id] });
    await vi.waitFor(() => expect(connect().disabled).toBe(false));
    flushSync(() => connect().click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith(device ? "/mcp/device/consent" : "/mcp/requests/request-one/consent", {
      decision: "approve", companyId: "company-one", allowWrites: false, allowConfiguration: false, ...(device ? { userCode: "MIST-YPED" } : {}),
    }));
  } finally { page.cleanup(); }
});


it("does not fetch client-selected favicons or trust names for branding", async () => {
  route.clientName = "Claude";
  route.clientOrigin = "https://unrecognized.example.test";
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.textContent).toContain(route.clientOrigin));
    expect(page.container.textContent).toContain("https://assistant.example.test");
    expect(page.container.querySelector('img[src^="https://"]')).toBeNull();
    expect(page.container.querySelector('img[src="/brands/claude-color.svg"]')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  } finally { page.cleanup(); }
});


it.each([
  { device: false, optOut: false },
  { device: false, optOut: true },
  { device: true, optOut: false },
  { device: true, optOut: true },
])("uses one write choice for requested work and configuration access: %j", async ({ device, optOut }) => {
  route.requestedConfigure = true;
  const page = setup(device);
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    flushSync(() => page.company("company-one")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe("true");
    expect(page.container.querySelectorAll('[role="checkbox"]:not([data-company-id])')).toHaveLength(1);
    expect(page.container.textContent).toContain("Edit the data of the checked organizations");
    expect(page.container.textContent).not.toContain("Allow configuring");
    if (optOut) flushSync(() => page.checkbox().click());
    flushSync(() => page.connect().click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith(
      device ? "/mcp/device/consent" : "/mcp/requests/request-one/consent",
      { decision: "approve", companyIds: ["company-one"], allowWrites: !optOut, allowConfiguration: !optOut, ...(device ? { userCode: "MIST-YPED" } : {}) },
    ));
  } finally { page.cleanup(); }
});

it.each([
  { requestedWrite: false, canWrite: true, enabled: true },
  { requestedWrite: true, canWrite: false, enabled: false },
])("keeps one write choice for configuration-only requests and viewer restrictions: %j", async ({ requestedWrite, canWrite, enabled }) => {
  Object.assign(route, { requestedWrite, requestedConfigure: true, canWrite });
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    flushSync(() => page.company("company-one")!.click());
    expect(page.checkbox().getAttribute("aria-checked")).toBe(String(enabled));
    expect(page.container.querySelectorAll('[role="checkbox"]:not([data-company-id])')).toHaveLength(1);
    expect(page.checkbox().disabled).toBe(!canWrite);
    flushSync(() => page.connect().click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allowWrites: false, allowConfiguration: enabled })));
  } finally { page.cleanup(); }
});


it("shows the fixed Grok agent and authorizing person before granting a Cursor client access", async () => {
  Object.assign(route, { agentConnection: true, requiresSignIn: true, clientName: "Cursor", clientOrigin: "https://www.cursor.com" });
  vi.mocked(api.post).mockImplementationOnce(async () => ({ providerKind: "grok_bot", authorizingPerson: "Test Operator",
    company: { id: "company-one", name: "Acme Research" }, agent: { id: "agent-grok", name: "Night Shift" },
    permissions: "Work as this agent. Execution requires a current task-bound session.", accessDuration: "Ongoing until revoked",
    pairingExpiresAt: new Date(Date.now() + 60_000).toISOString() }) as never);
  const page = setup(false, true);
  try {
    await vi.waitFor(() => expect(page.container.querySelector("#dot-pairing-code")).not.toBeNull());
    const input = page.container.querySelector<HTMLInputElement>("#dot-pairing-code")!;
    const connect = [...page.container.querySelectorAll("button")].find(button => button.textContent === "Allow agent connection")!;
    expect(connect.disabled).toBe(true);
    expect(page.container.textContent).not.toContain("Connect Dot");
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "g".repeat(32));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => expect(page.container.textContent).toContain("Allow this connection to work as Night Shift in Acme Research."));
    expect(page.container.textContent).toContain("Test Operator");
    expect(page.container.textContent).toContain("current task-bound session");
    expect(page.container.querySelector("h1")?.textContent).toBe("Connect Cursor to Paperclip");
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith("/dot-mcp/requests/request-one/dot-pairing/preview", { pairingCode: "g".repeat(32) }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    flushSync(() => connect.click());
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith("/dot-mcp/requests/request-one/dot-pairing", { pairingCode: "g".repeat(32) }));
  } finally { page.cleanup(); }
});

// --- Disconnect handling ---------------------------------------------------------

// The API client is mocked above, so build errors structurally; `classifyError` reads `status`.
const apiError = (message: string, status: number) => Object.assign(new Error(message), { name: "ApiError", status, body: { error: message } });
const unavailable = () => apiError("tenant_app_unavailable", 503);

it("shows readable copy without Retry when the request is gone, and keeps the device-code escape hatch", async () => {
  vi.mocked(api.get).mockRejectedValueOnce(apiError("Connection request not found", 404));
  const page = setup(true);
  try {
    await vi.waitFor(() => expect(page.container.querySelector('[data-query-view="error"]')).not.toBeNull());
    const alert = page.container.querySelector('[data-query-view="error"]')!;
    expect(alert.textContent).toContain("Connection request not found");
    expect(alert.textContent).not.toContain("tenant_app_unavailable");
    expect(alert.querySelector("button")).toBeNull();
    expect(page.container.textContent).toContain("Start a new connection from your assistant.");
    expect(Array.from(page.container.querySelectorAll("button")).some(item => item.textContent === "Enter a different code")).toBe(true);
  } finally { page.cleanup(); }
});

it("keeps the loaded request on screen when a refetch fails transiently", async () => {
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.company("company-one")).not.toBeNull());
    flushSync(() => page.company("company-one")!.click());
    vi.mocked(api.get).mockRejectedValueOnce(unavailable());
    await page.client.refetchQueries({ queryKey: ["mcp-request", route.id] });
    await vi.waitFor(() => expect(page.client.getQueryState(["mcp-request", route.id])?.status).toBe("error"));
    page.render();
    expect(page.company("company-one")?.getAttribute("aria-checked")).toBe("true");
    expect(page.container.querySelector('[data-query-view="error"]')).toBeNull();
    expect(page.container.textContent).not.toContain("tenant_app_unavailable");
    expect(page.connect().disabled).toBe(false);
  } finally { page.cleanup(); }
});

it("explains a rejected pairing code in readable copy and clears it when the code changes", async () => {
  Object.assign(route, { agentConnection: true, requiresSignIn: true });
  vi.mocked(api.post).mockImplementationOnce(async () => { throw apiError("This pairing code has expired.", 400); });
  const page = setup();
  try {
    await vi.waitFor(() => expect(page.container.querySelector("#dot-pairing-code")).not.toBeNull());
    const input = page.container.querySelector<HTMLInputElement>("#dot-pairing-code")!;
    const connect = Array.from(page.container.querySelectorAll("button")).find(button => button.textContent === "Allow agent connection")!;
    const enter = (value: string) => flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    enter("x".repeat(32));
    await vi.waitFor(() => expect(page.container.querySelector('[data-query-view="error"]')).not.toBeNull());
    expect(page.container.querySelector('[data-query-view="error"]')?.textContent).toContain("This pairing code has expired.");
    expect(connect.disabled).toBe(true);
    vi.mocked(api.post).mockImplementationOnce(async () => ({ company: { id: "company-one", name: "Dot Test Drive" }, agent: { id: "agent-one", name: "Dot" }, permissions: "Assigned work only", accessDuration: "Ongoing until revoked" }) as never);
    enter("y".repeat(32));
    expect(page.container.querySelector('[data-query-view="error"]')).toBeNull();
    await vi.waitFor(() => expect(page.container.textContent).toContain("Dot Test Drive"));
    expect(connect.disabled).toBe(false);
  } finally { page.cleanup(); }
});

// --- Assistant connections -------------------------------------------------------

it("removes one authorized organization after confirmation and warns before revoking with the last", async () => {
  const connection = { id: "connection-one", companyId: "company-one", clientName: "Claude", companyName: "Acme Research", companyPrefix: "ACM",
    user: { name: "Dotta", image: null }, scopes: ["paperclip:read"], createdAt: new Date(0).toISOString(), revokedAt: null,
    companies: [{ id: "company-one", name: "Acme Research", issuePrefix: "ACM" }, { id: "company-two", name: "Design Partners", issuePrefix: "DSG" }] };
  route.connections = [connection];
  vi.mocked(api.delete).mockImplementation(async (path: string) => {
    const companyId = path.split("/").at(-1)!;
    connection.companies = connection.companies.filter(item => item.id !== companyId);
    if (!connection.companies.length) route.connections = [];
    return { revoked: !connection.companies.length, companyIds: connection.companies.map(item => item.id) } as never;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(<QueryClientProvider client={client}><AssistantConnectionsPage /></QueryClientProvider>));
  const removeButton = (name: string) => container.querySelector(`button[aria-label="Remove ${name} from this connection"]`) as HTMLButtonElement | null;
  const dialogButton = (text: string) => Array.from(document.querySelectorAll('[role="alertdialog"] button')).find(item => item.textContent === text) as HTMLButtonElement | undefined;
  try {
    await vi.waitFor(() => expect(removeButton("Design Partners")).not.toBeNull());
    expect(container.textContent).toContain("Authorized organizations");
    flushSync(() => removeButton("Acme Research")!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("The other organizations keep working"));
    // Cancelling keeps the organization.
    flushSync(() => dialogButton("Cancel")!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(api.delete).not.toHaveBeenCalled();
    flushSync(() => removeButton("Acme Research")!.click());
    await vi.waitFor(() => expect(dialogButton("Remove")).toBeDefined());
    flushSync(() => dialogButton("Remove")!.click());
    await vi.waitFor(() => expect(api.delete).toHaveBeenCalledWith("/mcp/connections/connection-one/companies/company-one"));
    await vi.waitFor(() => expect(removeButton("Acme Research")).toBeNull());
    expect(removeButton("Design Partners")).not.toBeNull();
    // The last organization warns that removing it revokes the connection.
    flushSync(() => removeButton("Design Partners")!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Removing it revokes the whole connection"));
    expect(dialogButton("Remove and revoke")!.className).toContain("bg-destructive");
    flushSync(() => dialogButton("Remove and revoke")!.click());
    await vi.waitFor(() => expect(api.delete).toHaveBeenCalledWith("/mcp/connections/connection-one/companies/company-two"));
    await vi.waitFor(() => expect(container.textContent).toContain("No assistant connections."));
  } finally { flushSync(() => root.unmount()); container.remove(); client.clear(); }
});

it("asks before revoking a connection and styles the confirmation as destructive", async () => {
  route.connections = [{ id: "connection-two", companyId: "company-one", clientName: "Claude", companyName: "Acme Research", companyPrefix: "ACM",
    user: { name: "Dotta", image: null }, scopes: ["paperclip:read"], createdAt: new Date(0).toISOString(), revokedAt: null,
    companies: [{ id: "company-one", name: "Acme Research", issuePrefix: "ACM" }] }];
  vi.mocked(api.delete).mockImplementation(async () => { route.connections = []; return undefined as never; });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(<QueryClientProvider client={client}><AssistantConnectionsPage /></QueryClientProvider>));
  const revokeButton = () => Array.from(container.querySelectorAll("button")).find(item => item.textContent === "Revoke connection") as HTMLButtonElement | undefined;
  const dialogButton = (text: string) => Array.from(document.querySelectorAll('[role="alertdialog"] button')).find(item => item.textContent === text) as HTMLButtonElement | undefined;
  try {
    await vi.waitFor(() => expect(revokeButton()).toBeDefined());
    expect(revokeButton()!.className).toContain("text-destructive");
    flushSync(() => revokeButton()!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Revoke connection?"));
    // Cancelling keeps the connection.
    flushSync(() => dialogButton("Cancel")!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(api.delete).not.toHaveBeenCalled();
    flushSync(() => revokeButton()!.click());
    await vi.waitFor(() => expect(dialogButton("Revoke connection")).toBeDefined());
    expect(dialogButton("Revoke connection")!.className).toContain("bg-destructive");
    flushSync(() => dialogButton("Revoke connection")!.click());
    await vi.waitFor(() => expect(api.delete).toHaveBeenCalledWith("/mcp/connections/connection-two"));
  } finally { flushSync(() => root.unmount()); container.remove(); client.clear(); }
});
