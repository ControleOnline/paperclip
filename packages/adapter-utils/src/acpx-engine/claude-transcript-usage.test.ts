import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  claudeProjectDirName,
  createClaudeTranscriptUsageTracker,
  parseClaudeTranscriptUsageLine,
} from "./claude-transcript-usage.js";

const SESSION = "b1404bbb-2ace-4dff-97a6-938eba645160";
const CWD = "/home/paperclip/.paperclip/instances/default/projects/acme/_default/app";
const START = Date.parse("2026-12-26T20:46:26.000Z");

function assistant(id: string, at: string, usage: Record<string, number>) {
  return JSON.stringify({ type: "assistant", timestamp: at, sessionId: SESSION, message: { id, usage } }) + "\n";
}

const dirs: string[] = [];
async function home(): Promise<{ configDir: string; transcript: string; projectDir: string }> {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-usage-"));
  dirs.push(configDir);
  const projectDir = path.join(configDir, "projects", claudeProjectDirName(CWD));
  await fs.mkdir(projectDir, { recursive: true });
  return { configDir, projectDir, transcript: path.join(projectDir, `${SESSION}.jsonl`) };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("claude transcript usage (#185)", () => {
  it("names the project directory like Claude Code", () => {
    expect(claudeProjectDirName("/home/paperclip/.paperclip/x_default/app-community"))
      .toBe("-home-paperclip--paperclip-x-default-app-community");
  });

  it("ignores non-assistant lines, earlier turns and empty usage", () => {
    expect(parseClaudeTranscriptUsageLine(JSON.stringify({ type: "user", message: { usage: { input_tokens: 4 } } }), START)).toBeNull();
    expect(parseClaudeTranscriptUsageLine(assistant("m0", "2026-12-26T20:40:00.000Z", { input_tokens: 4 }), START)).toBeNull();
    expect(parseClaudeTranscriptUsageLine(assistant("m0", "2026-12-26T20:50:00.000Z", { input_tokens: 0 }), START)).toBeNull();
    expect(parseClaudeTranscriptUsageLine("{not json", START)).toBeNull();
  });

  it("checkpoints the billed usage appended after the turn started", async () => {
    const { configDir, transcript, projectDir } = await home();
    // An earlier turn of the resumed session must never be re-counted.
    await fs.writeFile(transcript, assistant("old", "2026-12-26T20:46:30.000Z", { input_tokens: 999, output_tokens: 999 }));
    const tracker = createClaudeTranscriptUsageTracker({ configDir, cwd: CWD, sessionId: () => SESSION, startedAtMs: START, minPollIntervalMs: 0 });
    await tracker.prime();
    expect(await tracker.poll()).toBeNull();

    // One line per content block repeats the message usage; output grows.
    await fs.appendFile(transcript,
      assistant("m1", "2026-12-26T20:47:00.000Z", { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })
      + assistant("m1", "2026-12-26T20:47:01.000Z", { input_tokens: 2, output_tokens: 300, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })
      + assistant("m2", "2026-12-26T20:48:00.000Z", { input_tokens: 3, output_tokens: 20, cache_read_input_tokens: 2000 }));
    // A subagent call is billed too.
    await fs.mkdir(path.join(projectDir, SESSION, "subagents"), { recursive: true });
    await fs.writeFile(path.join(projectDir, SESSION, "subagents", "agent-a.jsonl"),
      assistant("s1", "2026-12-26T20:49:00.000Z", { input_tokens: 5, output_tokens: 7 }));

    expect(await tracker.poll()).toEqual({
      inputTokens: 10, outputTokens: 327, cachedReadTokens: 3000, cachedWriteTokens: 50, totalTokens: 3387,
    });
  });

  it("keeps a partial trailing line for the next poll and throttles reads", async () => {
    const { configDir, transcript } = await home();
    let clock = 0;
    const tracker = createClaudeTranscriptUsageTracker({ configDir, cwd: CWD, sessionId: () => SESSION, startedAtMs: START, now: () => clock, minPollIntervalMs: 1000 });
    await tracker.prime();
    const line = assistant("m1", "2026-12-26T20:47:00.000Z", { input_tokens: 1, output_tokens: 2 });
    await fs.writeFile(transcript, line.slice(0, 20));
    expect(await tracker.poll()).toBeNull();
    await fs.appendFile(transcript, line.slice(20));
    clock = 500;
    expect(await tracker.poll()).toBeNull(); // throttled
    expect(await tracker.poll({ force: true })).toMatchObject({ inputTokens: 1, outputTokens: 2 });
  });

  it("finds a session whose project directory name differs and tolerates a missing session", async () => {
    const { configDir } = await home();
    const other = path.join(configDir, "projects", "-shortened-dir");
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, `${SESSION}.jsonl`), assistant("m1", "2026-12-26T20:47:00.000Z", { input_tokens: 4 }));
    const found = createClaudeTranscriptUsageTracker({ configDir, cwd: CWD, sessionId: () => SESSION, startedAtMs: START, minPollIntervalMs: 0 });
    expect(await found.poll()).toMatchObject({ inputTokens: 4 });
    const missing = createClaudeTranscriptUsageTracker({ configDir, cwd: CWD, sessionId: () => null, startedAtMs: START, minPollIntervalMs: 0 });
    await missing.prime();
    expect(await missing.poll()).toBeNull();
  });
});
