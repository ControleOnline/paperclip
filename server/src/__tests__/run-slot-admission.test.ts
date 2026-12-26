import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRunSlotsFull, HeldByPausingAgentRun, assertAgentRunSlotFree, instanceMaxConcurrentRuns, logHeldByPausingAgentRun,
  parseConfiguredMaxWorking,
} from "../services/heartbeat/run-slot-admission.js";

// Answers the admission queries in order: agent running count, agent limit
// (and whether it runs outside the instance limit or pauses the others), the
// company's running run of an agent that pauses the others, plugin config,
// instance running count.
function fakeTx(answers: Array<Record<string, unknown>>) {
  const queue = [...answers];
  const query: Record<string, unknown> = { from: () => query, innerJoin: () => query };
  query.where = () => {
    const rows = Promise.resolve([queue.shift()]);
    const chain = Object.assign(rows, { orderBy: () => chain, limit: () => chain });
    return chain;
  };
  return { select: () => query } as unknown as Parameters<typeof assertAgentRunSlotFree>[0];
}

const run = () => ({ id: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), retryOfRunId: null, contextSnapshot: {} });

describe("run slot admission", () => {
  const previous = process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
  afterEach(() => {
    if (previous === undefined) delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    else process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = previous;
  });

  it("reads the instance limit only from a whole positive integer", () => {
    expect(instanceMaxConcurrentRuns({})).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "0" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "abc" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "2.5" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "2abc" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "-1" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "2" })).toBe(2);
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: " 2 " })).toBe(2);
  });

  it("reads Simultaneous tasks only as an integer from 1 to 50 (#203)", () => {
    expect(parseConfiguredMaxWorking(5)).toBe(5);
    expect(parseConfiguredMaxWorking(0)).toBeNull();
    expect(parseConfiguredMaxWorking(51)).toBeNull();
    expect(parseConfiguredMaxWorking(2.5)).toBeNull();
    expect(parseConfiguredMaxWorking("5")).toBeNull();
  });

  it("lets the plugin field override the env instance limit immediately (#203)", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    await expect(assertAgentRunSlotFree(fakeTx([
      { count: 0 }, { limit: 1 }, {}, { configJson: { admission: { maxWorking: 5 } } }, { count: 4 },
    ]), run())).resolves.toBeUndefined();
    await expect(assertAgentRunSlotFree(fakeTx([
      { count: 0 }, { limit: 1 }, {}, { configJson: { admission: { maxWorking: 4 } } }, { count: 4 },
    ]), run())).rejects.toMatchObject({ name: "AgentRunSlotsFull", running: 4, limit: 4 });
  });

  it("keeps the per-agent slot rule without an instance limit", async () => {
    delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1 }, {}, { configJson: {} }]), run())).resolves.toBeUndefined();
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 1 }, { limit: 1 }]), run())).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("leaves a run queued while the instance already runs its limit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "2";
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1 }, {}, { configJson: {} }, { count: 1 }]), run())).resolves.toBeUndefined();
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1 }, {}, { configJson: {} }, { count: 2 }]), run()))
      .rejects.toMatchObject({ name: "AgentRunSlotsFull", running: 2, limit: 2 });
  });

  it("starts an agent outside the instance limit even when the instance is full", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    // No instance count is answered: the exempt agent never reads it.
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1, outsideHostLimit: true }]), run()))
      .resolves.toBeUndefined();
  });

  it("keeps the agent's own slot limit for an agent outside the instance limit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 1 }, { limit: 1, outsideHostLimit: true }]), run()))
      .rejects.toMatchObject({ name: "AgentRunSlotsFull", running: 1, limit: 1 });
  });

  it("still holds other agents at the instance limit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1, outsideHostLimit: false }, {}, { configJson: {} }, { count: 1 }]), run()))
      .rejects.toMatchObject({ name: "AgentRunSlotsFull", running: 1, limit: 1 });
  });

  it("holds an agent while an agent that pauses the others runs, even outside the instance limit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    await expect(assertAgentRunSlotFree(fakeTx([
      { count: 0 }, { limit: 1, outsideHostLimit: true }, { runId: "incident-run", agentId: "sysadmin" },
    ]), run())).rejects.toMatchObject({ name: "HeldByPausingAgentRun", pausingRunId: "incident-run", pausingAgentId: "sysadmin" });
  });

  it("starts the agent that pauses the others without looking for a pausing run", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1, outsideHostLimit: true, pausesOthers: true }]), run()))
      .resolves.toBeUndefined();
  });

  it("starts an agent that pauses the others at once, even without outsideInstanceRunLimit and with the instance full", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "1";
    // No pausing-run lookup and no instance count are answered: the pausing agent reads neither.
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1, outsideHostLimit: false, pausesOthers: true }]), run()))
      .resolves.toBeUndefined();
  });

  it("logs a held run once per pausing run and ignores other slot refusals", () => {
    const held = run();
    expect(logHeldByPausingAgentRun(new AgentRunSlotsFull(held.agentId, 1, 1), held)).toBe(false);
    expect(logHeldByPausingAgentRun(new HeldByPausingAgentRun(held.agentId, "incident-1", "sysadmin"), held)).toBe(true);
    expect(logHeldByPausingAgentRun(new HeldByPausingAgentRun(held.agentId, "incident-1", "sysadmin"), held)).toBe(false);
    expect(logHeldByPausingAgentRun(new HeldByPausingAgentRun(held.agentId, "incident-2", "sysadmin"), held)).toBe(true);
  });
});
