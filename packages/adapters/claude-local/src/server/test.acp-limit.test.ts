import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";

const {
  ensureAdapterExecutionTargetDirectory,
  ensureAdapterExecutionTargetCommandResolvable,
  maybeRunSandboxInstallCommand,
  runAdapterExecutionTargetProcess,
  describeAdapterExecutionTarget,
  resolveAdapterExecutionTargetCwd,
  probeResult,
} = vi.hoisted(() => {
  const probeResult: {
    value: { exitCode: number; stdout: string; stderr: string };
    throwError: Error | null;
  } = {
    value: { exitCode: 1, stdout: "", stderr: "" },
    throwError: null,
  };
  return {
    probeResult,
    ensureAdapterExecutionTargetDirectory: vi.fn(async () => {}),
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => {}),
    maybeRunSandboxInstallCommand: vi.fn(async () => null),
    runAdapterExecutionTargetProcess: vi.fn(async () => {
      if (probeResult.throwError) throw probeResult.throwError;
      return {
        exitCode: probeResult.value.exitCode,
        signal: null,
        timedOut: false,
        stdout: probeResult.value.stdout,
        stderr: probeResult.value.stderr,
        pid: 123,
        startedAt: new Date().toISOString(),
      };
    }),
    describeAdapterExecutionTarget: vi.fn(() => "Daytona"),
    resolveAdapterExecutionTargetCwd: vi.fn(() => "/home/daytona/paperclip-workspace"),
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetDirectory,
    ensureAdapterExecutionTargetCommandResolvable,
    maybeRunSandboxInstallCommand,
    runAdapterExecutionTargetProcess,
    describeAdapterExecutionTarget,
    resolveAdapterExecutionTargetCwd,
  };
});

// ControleOnline fork (#75): the ACP lane's own probe is stubbed as
// inconclusive; the CLI diagnostic it falls back to runs against the stubbed
// process above.
const { testClaudeAcpEnvironment } = vi.hoisted(() => ({ testClaudeAcpEnvironment: vi.fn() }));
vi.mock("./acp.js", async () => {
  const actual = await vi.importActual<typeof import("./acp.js")>("./acp.js");
  return {
    ...actual,
    testClaudeAcpEnvironment,
    resolveClaudeExecutionEngineForRun: vi.fn(async (input: { config: Record<string, unknown> }) =>
      ({ engine: input.config.engine === "cli" ? "cli" : "acp", explicit: true })),
  };
});

import { testEnvironment } from "./test.js";
import { buildClaudeProbeLimitCheck } from "./acp.js";

const sandboxTarget: AdapterExecutionTarget = {
  kind: "remote",
  transport: "sandbox",
  providerKey: "daytona",
  remoteCwd: "/home/daytona/paperclip-workspace",
  runner: {
    execute: async () => ({
      exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString(),
    }),
  },
};
const initLine =
  '{"type":"system","subtype":"init","cwd":"/home/daytona/paperclip-workspace","session_id":"abc","tools":["Bash","Read"]}';
const usageLimitedStdout = [
  initLine,
  '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Claude usage limit reached. Your limit resets 3pm (UTC).","session_id":"abc"}',
].join("\n");
const inconclusiveAcp = {
  adapterType: "claude_local",
  status: "warn" as const,
  testedAt: new Date().toISOString(),
  checks: [
    { code: "claude_engine_selected", level: "info" as const, message: "Execution engine selected: ACP." },
    { code: "claude_acp_login_probe_unavailable", level: "warn" as const, message: "The Claude login probe did not complete." },
  ],
};
const ctx = {
  companyId: "company-1",
  adapterType: "claude_local",
  config: { model: "claude-opus-5", command: "claude" },
  executionTarget: sandboxTarget,
  environmentName: "Daytona",
};

afterEach(() => {
  vi.clearAllMocks();
  probeResult.throwError = null;
});

describe("ACP probe inconclusive: CLI usage-limit diagnostic (#75)", () => {
  it("adds the CLI usage-limited check to an inconclusive ACP result", async () => {
    testClaudeAcpEnvironment.mockResolvedValue(inconclusiveAcp);
    probeResult.value = { exitCode: 1, stdout: usageLimitedStdout, stderr: "" };

    const result = await testEnvironment(ctx);

    expect(result.checks.map((check) => check.code)).toEqual([
      "claude_engine_selected", "claude_acp_login_probe_unavailable", "claude_hello_probe_usage_limited",
    ]);
    expect(result.checks.at(-1)?.message).toMatch(/Retry in \d+ minutes\./);
  });

  it("keeps the ACP result as it was when the CLI shows no limit", async () => {
    testClaudeAcpEnvironment.mockResolvedValue(inconclusiveAcp);
    probeResult.value = {
      exitCode: 1,
      stdout: [initLine, '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom","session_id":"abc"}'].join("\n"),
      stderr: "",
    };
    expect(await testEnvironment(ctx)).toEqual(inconclusiveAcp);
  });

  it("does not run the CLI when the ACP probe concluded", async () => {
    const passed = { ...inconclusiveAcp, status: "pass" as const,
      checks: [{ code: "claude_hello_probe_passed", level: "info" as const, message: "ok" }] };
    testClaudeAcpEnvironment.mockResolvedValue(passed);
    expect(await testEnvironment(ctx)).toEqual(passed);
    expect(runAdapterExecutionTargetProcess).not.toHaveBeenCalled();
  });

  it("states the provider's reset in the check, and nothing when none is given", () => {
    const now = new Date("2026-12-08T14:00:00Z");
    const limited = buildClaudeProbeLimitCheck("claude_acp", { stdout: usageLimitedStdout }, now);
    expect(limited).toMatchObject({ code: "claude_acp_hello_probe_usage_limited", level: "warn" });
    expect(limited?.message).toMatch(/Retry in \d+ minutes\.$/);
    const noReset = buildClaudeProbeLimitCheck("claude", { stdout: "Claude usage limit reached." }, now);
    expect(noReset?.message).toBe("Claude hello probe hit the subscription usage limit.");
    expect(buildClaudeProbeLimitCheck("claude", { stdout: "boom" }, now)).toBeNull();
  });
});
