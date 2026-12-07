// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ProjectWorkspace } from "@paperclipai/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWorkspaceBranchSyncCard } from "./ProjectWorkspaceBranchSyncCard";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockProjectsApi = vi.hoisted(() => ({
  updateWorkspace: vi.fn(),
  syncWorkspaceBranch: vi.fn(),
}));
vi.mock("../api/projects", () => ({ projectsApi: mockProjectsApi }));

function workspace(overrides: Partial<ProjectWorkspace> = {}): ProjectWorkspace {
  const now = new Date("2026-12-06T00:00:00Z");
  return {
    id: "workspace-1",
    companyId: "company-1",
    projectId: "project-1",
    name: "Governance",
    sourceType: "local_path",
    cwd: "/srv/agents-mcp",
    repoUrl: "https://github.com/example/agents-mcp",
    repoRef: null,
    defaultRef: null,
    visibility: "default",
    setupCommand: null,
    cleanupCommand: null,
    remoteProvider: null,
    remoteWorkspaceRef: null,
    sharedWorkspaceKey: null,
    metadata: null,
    runtimeConfig: null,
    isPrimary: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function button(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === label)!;
}

describe("ProjectWorkspaceBranchSyncCard", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;
  const onChanged = vi.fn();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockProjectsApi.updateWorkspace.mockResolvedValue(workspace());
    mockProjectsApi.syncWorkspaceBranch.mockResolvedValue(workspace());
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
    vi.clearAllMocks();
  });

  function render(value: ProjectWorkspace) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    root = createRoot(container);
    act(() => root!.render(
      <QueryClientProvider client={queryClient}>
        <ProjectWorkspaceBranchSyncCard projectId="project-1" workspace={value} companyId="company-1" onChanged={onChanged} />
      </QueryClientProvider>,
    ));
  }

  it("saves the branch to follow", async () => {
    render(workspace());

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Branch"]')!, "master");
    });
    await act(async () => {
      button(container, "Save branch sync").click();
      await flush();
    });

    expect(mockProjectsApi.updateWorkspace).toHaveBeenCalledWith(
      "project-1",
      "workspace-1",
      { branchSync: { enabled: true, branch: "master", intervalMinutes: 0 } },
      "company-1",
    );
    expect(onChanged).toHaveBeenCalled();
  });

  it("shows the current commit and why a sync left the checkout alone", async () => {
    render(workspace({
      branchSync: {
        enabled: true,
        branch: "master",
        intervalMinutes: 0,
        state: {
          status: "local_changes",
          headCommit: "1111111111111111111111111111111111111111",
          remoteCommit: "2222222222222222222222222222222222222222",
          message: "1 tracked file(s) have local changes. Commit or discard them to resume syncing.",
          lastAttemptAt: "2026-12-06T12:05:00.000Z",
          lastSyncedAt: "2026-12-06T12:00:00.000Z",
        },
      },
    }));

    expect(container.textContent).toContain("Local changes kept");
    expect(container.textContent).toContain("111111111111");
    expect(container.textContent).toContain("origin/master");
    expect(container.textContent).toContain("222222222222");
    expect(container.textContent).toContain("Commit or discard them to resume syncing.");

    await act(async () => {
      button(container, "Sync now").click();
      await flush();
    });
    expect(mockProjectsApi.syncWorkspaceBranch).toHaveBeenCalledWith("project-1", "workspace-1", "company-1");
  });
});
