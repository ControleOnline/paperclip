import { describe, expect, it } from "vitest";
import { isStaleLocalIsolatedWorkspace } from "./environment-selection.js";

const missing = () => false;
const present = () => true;
const base = { status: "active", mode: "isolated_workspace", providerType: "local_fs", cwd: "/attempts/a1/workspace" } as const;

describe("isStaleLocalIsolatedWorkspace", () => {
  it("flags an open local isolated workspace whose cwd is gone", () => {
    expect(isStaleLocalIsolatedWorkspace(base as never, missing)).toBe(true);
  });

  it("keeps a workspace whose cwd still exists", () => {
    expect(isStaleLocalIsolatedWorkspace(base as never, present)).toBe(false);
  });

  it.each(["archived", "cleanup_failed"])("ignores a %s workspace", (status) => {
    expect(isStaleLocalIsolatedWorkspace({ ...base, status } as never, missing)).toBe(false);
  });

  it("ignores shared and non-local workspaces", () => {
    expect(isStaleLocalIsolatedWorkspace({ ...base, mode: "shared_workspace" } as never, missing)).toBe(false);
    expect(isStaleLocalIsolatedWorkspace({ ...base, providerType: "git_worktree" } as never, missing)).toBe(false);
  });

  it("ignores a missing workspace or an empty cwd", () => {
    expect(isStaleLocalIsolatedWorkspace(null, missing)).toBe(false);
    expect(isStaleLocalIsolatedWorkspace({ ...base, cwd: null } as never, missing)).toBe(false);
  });
});
