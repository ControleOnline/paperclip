import { describe, expect, it, vi } from "vitest";
import { COMPANY, createEnv } from "./env.js";

const RATE_LIMITED = new Error("Rate limit exceeded for secret resolution");

async function imported(pluginOptions: Parameters<typeof createEnv>[1] = {}) {
  const env = await createEnv({ syncMode: "bidirectional" }, pluginOptions);
  for (const n of [1, 2, 3]) env.fake.addIssue({ id: `1000${n}`, key: `TMS-${n}`, summary: `Task ${n}` });
  await env.sync();
  // Past any cached value: the next Jira call resolves the secret again.
  env.clock.advance(10 * 60_000);
  const resolve = vi.spyOn(env.harness.ctx.secrets, "resolve");
  return { env, resolve, issues: await env.issues() };
}

function finished(env: Awaited<ReturnType<typeof createEnv>>) {
  return env.harness.logs.filter((l) => l.message === "jira sync finished" && l.meta?.companyId === COMPANY).at(-1)?.meta;
}

describe("secret resolution and outbound retries (#61)", () => {
  it("resolves the Jira secret once for a burst of issue updates instead of once per issue", async () => {
    const { env, resolve, issues } = await imported();
    for (const issue of issues) await env.updateIssue(issue.id, { status: "in_review" });
    expect(env.fake.transitionsApplied).toHaveLength(3);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("redoes a projection that hit the secret rate limit on the next sync and clears lastError", async () => {
    const { env, resolve, issues } = await imported({ outboundRetryBaseMs: 60 * 60_000 });
    resolve.mockRejectedValueOnce(RATE_LIMITED);
    await env.updateIssue(issues[0]!.id, { status: "in_review" });
    expect(env.fake.transitionsApplied).toEqual([]);

    await env.sync();
    expect(env.fake.transitionsApplied).toHaveLength(1);
    expect(env.fake.transitionsApplied[0]!.transitionId).toBe("31");
    expect(finished(env)).toMatchObject({ errors: 0, lastError: null });
    const health = await env.harness.getData<{ health: { lastError: unknown } }>("health", { companyId: COMPANY });
    expect(health.health.lastError).toBeNull();
  });

  it("backs off and retries the failed projection without waiting for the next sync", async () => {
    const { env, resolve, issues } = await imported({ outboundRetryBaseMs: 5 });
    resolve.mockRejectedValueOnce(RATE_LIMITED).mockRejectedValueOnce(RATE_LIMITED);
    await env.updateIssue(issues[0]!.id, { status: "in_review" });
    await expect.poll(() => env.fake.transitionsApplied, { timeout: 5_000, interval: 10 }).toHaveLength(1);
  });
});
