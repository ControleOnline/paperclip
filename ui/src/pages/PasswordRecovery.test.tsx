// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForgotPasswordPage, ResetPasswordPage } from "./PasswordRecovery";

const requestPasswordResetMock = vi.hoisted(() => vi.fn());
const resetPasswordMock = vi.hoisted(() => vi.fn());

vi.mock("../api/auth", () => {
  class AuthApiError extends Error {
    status: number;
    code: string | null;
    body: unknown = null;
    constructor(message: string, status: number, code: string | null = null) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  return {
    AuthApiError,
    authApi: {
      requestPasswordReset: (input: unknown) => requestPasswordResetMock(input),
      resetPassword: (input: unknown) => resetPasswordMock(input),
    },
  };
});

vi.mock("@/components/AsciiArtAnimation", () => ({ AsciiArtAnimation: () => null }));
vi.mock("../context/ThemeContext", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn(), toggleTheme: vi.fn() }),
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: null,
    selectedCompanyId: null,
    companies: [],
    selectionSource: "manual",
    loading: false,
    error: null,
    setSelectedCompanyId: vi.fn(),
    reloadCompanies: vi.fn(),
    createCompany: vi.fn(),
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  flushSync(() => {});
  await Promise.resolve();
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  flushSync(() => {});
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function submit(form: HTMLFormElement) {
  flushSync(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("password recovery pages (paperclip#169)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    requestPasswordResetMock.mockResolvedValue(undefined);
    resetPasswordMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount(path: string) {
    root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => {
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route path="/auth/forgot-password" element={<ForgotPasswordPage />} />
              <Route path="/auth/reset-password" element={<ResetPasswordPage />} />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flush();
  }

  it("rejects an invalid email without calling the API", async () => {
    await mount("/auth/forgot-password");
    setInputValue(container.querySelector("input#forgot-email")!, "not-an-email");
    submit(container.querySelector("form")!);
    await flush();
    expect(requestPasswordResetMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Enter a valid email address.");
  });

  it("shows the same neutral confirmation after a request", async () => {
    await mount("/auth/forgot-password");
    setInputValue(container.querySelector("input#forgot-email")!, "ana@example.com");
    submit(container.querySelector("form")!);
    await vi.waitFor(() => expect(requestPasswordResetMock).toHaveBeenCalledWith({ email: "ana@example.com" }));
    await flush();
    expect(container.textContent).toContain("If an account exists for ana@example.com");
    expect(container.textContent).toContain("expires in 1 hour");
    expect(container.textContent).toContain("Resend email (30s)");
  });

  it("shows the invalid-link state when there is no token", async () => {
    await mount("/auth/reset-password");
    expect(container.textContent).toContain("This link can't be used");
    expect(container.querySelector("form")).toBeNull();
  });

  it("requires matching passwords before resetting", async () => {
    await mount("/auth/reset-password?token=tok");
    setInputValue(container.querySelector("input#reset-password")!, "longenough1");
    setInputValue(container.querySelector("input#reset-password-confirm")!, "different12");
    submit(container.querySelector("form")!);
    await flush();
    expect(resetPasswordMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain("The passwords don't match.");
  });

  it("resets the password with the token and confirms", async () => {
    await mount("/auth/reset-password?token=tok");
    setInputValue(container.querySelector("input#reset-password")!, "longenough1");
    setInputValue(container.querySelector("input#reset-password-confirm")!, "longenough1");
    submit(container.querySelector("form")!);
    await vi.waitFor(() =>
      expect(resetPasswordMock).toHaveBeenCalledWith({ token: "tok", newPassword: "longenough1" }),
    );
    await flush();
    expect(container.textContent).toContain("Password changed");
  });
});
