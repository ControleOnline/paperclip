import { describe, expect, it, vi } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { SYNC_JOB_KEY } from "../src/manifest.js";
import { isCompanyScopeDenied } from "../src/worker.js";
import { COMPANY, createEnv } from "./env.js";

const OTHER_COMPANY = "co-unconfigured";
const PLUGIN = "b5e28975-24f8-44e4-9a94-58eb5647a662";

function scopeDenied(method: string): JsonRpcCallError {
  return new JsonRpcCallError({
    code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED,
    message: `Plugin "${PLUGIN}" is not allowed to perform "${method}": company context is required`,
  });
}

/**
 * A scheduled job runs without a company-scoped invocation. The host admits a
 * company-scoped call only for companies the plugin is configured for and
 * denies the rest with "company context is required".
 */
async function createJobEnv(allowed: (companyId: string | undefined) => boolean) {
  const env = await createEnv();
  env.harness.seed({ companies: [{ id: OTHER_COMPANY, name: "Other" } as never] });
  const original = env.harness.ctx.config.get.bind(env.harness.ctx.config);
  const configGet = vi.spyOn(env.harness.ctx.config, "get").mockImplementation(async (companyId?: string) => {
    if (!allowed(companyId)) throw scopeDenied("config.get");
    return original(companyId);
  });
  env.fake.addIssue({ id: "10001", key: "TMS-1", summary: "Scheduled import" });
  return { ...env, configGet };
}

describe("scheduled jira-sync job (no company context)", () => {
  it("syncs the configured company and skips companies the host denies", async () => {
    const env = await createJobEnv((companyId) => companyId === COMPANY);
    await env.sync();

    expect(env.configGet).toHaveBeenCalledWith(COMPANY);
    expect(env.configGet).toHaveBeenCalledWith(OTHER_COMPANY);
    expect(env.configGet.mock.calls.every(([companyId]) => typeof companyId === "string" && companyId.length > 0)).toBe(true);
    expect(await env.issues()).toHaveLength(1);
    expect(env.harness.logs.filter((l) => l.level === "error")).toEqual([]);
    expect(env.harness.logs.some((l) => l.message === "jira sync finished" && l.meta?.companyId === COMPANY)).toBe(true);
    expect(env.harness.logs.some((l) => l.message === "jira sync finished" && l.meta?.companyId === OTHER_COMPANY)).toBe(false);
  });

  it("does not log an error when no company is configured yet", async () => {
    const env = await createJobEnv(() => false);
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule" });

    expect(await env.issues()).toHaveLength(0);
    expect(env.harness.logs.filter((l) => l.level === "error")).toEqual([]);
    expect(env.harness.logs.some((l) => l.message === "jira sync skipped: no company has the connector enabled")).toBe(true);
  });

  it("still reports other host failures as sync errors", async () => {
    const env = await createEnv();
    vi.spyOn(env.harness.ctx.config, "get").mockRejectedValue(new Error("database unavailable"));
    await expect(env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule" })).rejects.toThrow("database unavailable");
  });

  it("fails the run when the poll fails, after trying every company (#49)", async () => {
    const env = await createJobEnv((companyId) => companyId === COMPANY);
    env.fake.candidates = () => {
      throw new Error("Missing or unknown invocation scope");
    };
    await expect(env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule", companyIds: [COMPANY] }))
      .rejects.toThrow(/jira sync failed for co-1: 1 error\(s\), last: .*Missing or unknown invocation scope/);
    expect(await env.issues()).toHaveLength(0);
  });

  it("recognises the host scope denial by code and by message", () => {
    expect(isCompanyScopeDenied(scopeDenied("config.get"))).toBe(true);
    expect(isCompanyScopeDenied(new Error(`Plugin "${PLUGIN}" is not allowed to perform "state.get": company context is required`))).toBe(true);
    expect(isCompanyScopeDenied(new Error("jira 500"))).toBe(false);
    expect(isCompanyScopeDenied(null)).toBe(false);
  });
});

describe("scheduled jira-sync job with the host's configured companies", () => {
  it("syncs only the companies the host hands the job, without listing every company", async () => {
    const env = await createJobEnv((companyId) => companyId === COMPANY);
    const list = vi.spyOn(env.harness.ctx.companies, "list");
    await env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule", companyIds: [COMPANY] });

    expect(list).not.toHaveBeenCalled();
    expect(env.configGet.mock.calls.map(([companyId]) => companyId)).not.toContain(OTHER_COMPANY);
    expect(await env.issues()).toHaveLength(1);
    expect(env.harness.logs.filter((l) => l.level === "error")).toEqual([]);
  });
});
