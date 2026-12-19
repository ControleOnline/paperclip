import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import manifest, { SYNC_JOB_KEY } from "../src/manifest.js";
import { baseConfig, COMPANY, createEnv } from "./env.js";

const MIN = 60_000;

function withoutInterval() {
  const { syncIntervalMinutes: _omit, ...rest } = baseConfig();
  return rest;
}

async function setup(overrides: Record<string, unknown> = {}) {
  const env = await createEnv(overrides);
  env.fake.addIssue({ number: 1, title: "Tarefa", labels: ["paperclip"] });
  const fetchSpy = vi.spyOn(env.fake, "fetch");
  const run = (trigger: "schedule" | "manual") => env.harness.runJob(SYNC_JOB_KEY, { trigger, companyIds: [COMPANY] });
  return { env, fetchSpy, run };
}

describe("syncIntervalMinutes", () => {
  it("defaults to 15 and is clamped to 5-120", () => {
    expect(parseConfig(withoutInterval()).config.syncIntervalMinutes).toBe(15);
    expect(parseConfig({ ...withoutInterval(), syncIntervalMinutes: 1 }).config.syncIntervalMinutes).toBe(5);
    expect(parseConfig({ ...withoutInterval(), syncIntervalMinutes: 999 }).config.syncIntervalMinutes).toBe(120);
    expect(parseConfig({ ...withoutInterval(), syncIntervalMinutes: 30 }).config.syncIntervalMinutes).toBe(30);
  });

  it("is declared in the manifest schema and the job ticks every 5 minutes", () => {
    const prop = (manifest.instanceConfigSchema as any).properties.syncIntervalMinutes;
    expect(prop).toMatchObject({ type: "integer", minimum: 5, maximum: 120, default: 15, title: "Intervalo de leitura do GitHub (minutos)" });
    expect(manifest.jobs?.find((j) => j.jobKey === SYNC_JOB_KEY)?.schedule).toBe("*/5 * * * *");
  });

  it("skips scheduled rounds before the interval without calling GitHub, and runs after it", async () => {
    const { env, fetchSpy, run } = await setup({ syncIntervalMinutes: 15 });
    await run("schedule");
    expect(await env.issues()).toHaveLength(1);
    const first = fetchSpy.mock.calls.length;
    expect(first).toBeGreaterThan(0);

    env.clock.advance(5 * MIN);
    await run("schedule");
    env.clock.advance(5 * MIN);
    await run("schedule");
    expect(fetchSpy.mock.calls.length).toBe(first);

    env.clock.advance(5 * MIN - 10_000); // 15 min minus 10 s: inside the 30 s slack
    await run("schedule");
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(first);
  });

  it("uses 15 minutes when the field is not set", async () => {
    const env = await createEnv({ syncIntervalMinutes: undefined });
    env.fake.addIssue({ number: 1, title: "Tarefa", labels: ["paperclip"] });
    const fetchSpy = vi.spyOn(env.fake, "fetch");
    const run = () => env.harness.runJob(SYNC_JOB_KEY, { trigger: "schedule", companyIds: [COMPANY] });
    await run();
    const first = fetchSpy.mock.calls.length;
    env.clock.advance(10 * MIN);
    await run();
    expect(fetchSpy.mock.calls.length).toBe(first);
    env.clock.advance(5 * MIN);
    await run();
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(first);
  });

  it("a manual run ignores the interval", async () => {
    const { env, fetchSpy, run } = await setup({ syncIntervalMinutes: 60 });
    await run("schedule");
    const first = fetchSpy.mock.calls.length;
    env.clock.advance(1 * MIN);
    await run("manual");
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(first);
  });
});
