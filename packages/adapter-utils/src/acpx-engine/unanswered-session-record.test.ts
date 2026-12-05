import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from "acpx/runtime";
import { describe, expect, it } from "vitest";
import { resetUnansweredSessionRecord } from "./unanswered-session-record.js";

// A controlled ACP peer that behaves like the Gemini CLI: a session is stored
// only after a completed turn. A failed prompt (503/429) leaves it unstored, and
// session/load of an unstored id fails with -32603 "Invalid session identifier".
const peer = String.raw`
const fs = require('node:fs');
const send = x => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
const stored = () => { try { return JSON.parse(fs.readFileSync(process.env.STORED, 'utf8')); } catch { return []; } };
let next = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: process.env.SESSION_PREFIX + (next++) } });
  else if (m.method === 'session/load') {
    if (stored().includes(m.params.sessionId)) send({ id: m.id, result: {} });
    else send({ id: m.id, error: { code: -32603, message: 'Internal error', data: { details: 'Invalid session identifier' } } });
  }
  else if (m.method === 'session/prompt') {
    if (process.env.FAIL_PROMPT === '1') send({ id: m.id, error: { code: -32603, message: 'Internal error', data: { details: '503 Service Unavailable' } } });
    else {
      fs.writeFileSync(process.env.STORED, JSON.stringify([...stored(), m.params.sessionId]));
      send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
  }
  else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
});`;

type Runtime = ReturnType<typeof createAcpRuntime>;

async function withRuntime<T>(dir: string, prefix: string, failPrompt: boolean, run: (input: {
  runtime: Runtime; methods: string[];
}) => Promise<T>): Promise<T> {
  const children: ChildProcess[] = [];
  const methods: string[] = [];
  const runtime = createAcpRuntime({
    cwd: dir,
    agentRegistry: createAgentRegistry({ overrides: { gemini: { argv: ["fixture"] } } as never }),
    sessionStore: createRuntimeStore({ stateDir: join(dir, "state") }),
    permissionMode: "deny-all",
    onAcpMessage: (direction, value) => { if (direction === "outbound") methods.push((value as { method: string }).method); },
    spawnAgent: () => {
      const child = spawn(process.execPath, ["-e", peer], {
        cwd: dir,
        env: { ...process.env, SESSION_PREFIX: prefix, STORED: join(dir, "stored.json"), FAIL_PROMPT: failPrompt ? "1" : "0" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(child);
      return child;
    },
  });
  try {
    return await run({ runtime, methods });
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  }
}

async function prompt(runtime: Runtime, handle: Awaited<ReturnType<Runtime["ensureSession"]>>, requestId: string) {
  const turn = runtime.startTurn({ handle, text: "fixture", mode: "prompt", requestId, timeoutMs: 5_000 });
  const drain = (async () => { for await (const _event of turn.events) { /* drain */ } })();
  const result = await turn.result;
  await drain;
  return result;
}

const store = (dir: string) => createRuntimeStore({ stateDir: join(dir, "state") });

describe("a saved ACPX record whose provider session never answered", () => {
  async function failFirstTurn(dir: string) {
    await withRuntime(dir, "unstored-", true, async ({ runtime }) => {
      const handle = await runtime.ensureSession({ sessionKey: "paperclip-session-key", agent: "gemini", mode: "persistent", cwd: dir });
      expect(handle.backendSessionId).toBe("unstored-0");
      expect(await prompt(runtime, handle, "first")).toMatchObject({ status: "failed" });
      await runtime.close({ handle, reason: "run failed", discardPersistentState: false });
    });
  }

  it("fails every later turn while it is reused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acpx-unanswered-"));
    try {
      await failFirstTurn(dir);
      await withRuntime(dir, "retry-", false, async ({ runtime, methods }) => {
        const handle = await runtime.ensureSession({ sessionKey: "paperclip-session-key", agent: "gemini", mode: "persistent", cwd: dir });
        expect(handle.backendSessionId).toBe("unstored-0");
        const result = await prompt(runtime, handle, "retry");
        expect(result).toMatchObject({ status: "failed", error: { detailCode: "SESSION_RESUME_REQUIRED" } });
        expect(methods).not.toContain("session/prompt");
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("is replaced by a new provider session after the reset, and a record with a reply is kept", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acpx-unanswered-"));
    try {
      await failFirstTurn(dir);
      expect(await resetUnansweredSessionRecord(store(dir), "paperclip-session-key")).toBe(true);
      // Already marked: a second call changes nothing.
      expect(await resetUnansweredSessionRecord(store(dir), "paperclip-session-key")).toBe(false);
      await withRuntime(dir, "retry-", false, async ({ runtime, methods }) => {
        const handle = await runtime.ensureSession({ sessionKey: "paperclip-session-key", agent: "gemini", mode: "persistent", cwd: dir });
        expect(handle.backendSessionId).toBe("retry-0");
        expect(await prompt(runtime, handle, "retry")).toMatchObject({ status: "completed" });
        expect(methods).not.toContain("session/load");
        await runtime.close({ handle, reason: "fixture cleanup" });
      });
      expect(await resetUnansweredSessionRecord(store(dir), "paperclip-session-key")).toBe(false);
      await withRuntime(dir, "later-", false, async ({ runtime, methods }) => {
        const handle = await runtime.ensureSession({ sessionKey: "paperclip-session-key", agent: "gemini", mode: "persistent", cwd: dir });
        expect(handle.backendSessionId).toBe("retry-0");
        expect(await prompt(runtime, handle, "later")).toMatchObject({ status: "completed" });
        expect(methods).toContain("session/load");
        await runtime.close({ handle, reason: "fixture cleanup" });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("ignores a missing record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acpx-unanswered-"));
    try {
      expect(await resetUnansweredSessionRecord(store(dir), "missing")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
