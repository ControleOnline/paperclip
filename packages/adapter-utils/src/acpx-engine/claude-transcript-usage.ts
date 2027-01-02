import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";

/**
 * Billed usage recovered from the Claude Code session transcript (#185).
 *
 * claude-agent-acp streams `usage_update` during a turn with only context
 * occupancy (`used`/`size`); the billed token breakdown arrives once, in the
 * `session/prompt` response. A run that ends before that response (server
 * shutdown, lost process, cancelled bridge) therefore checkpointed zero tokens
 * even after many provider calls. Claude Code writes every assistant message,
 * with its provider `usage`, to `<configDir>/projects/<cwd>/<sessionId>.jsonl`
 * as the turn runs, so this tracker folds that file into each checkpoint.
 *
 * Only lines appended after the turn started are counted (byte baseline plus a
 * timestamp floor), so a resumed session never re-counts earlier turns. The
 * result is a lower bound: the last provider call may still be streaming.
 */
export interface ClaudeTranscriptUsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  totalTokens: number;
}

export interface ClaudeTranscriptUsageTracker {
  /** Record the byte baseline of the files that already exist. */
  prime(): Promise<void>;
  /** Usage observed since the turn started, or null when none was found. */
  poll(options?: { force?: boolean }): Promise<ClaudeTranscriptUsageBreakdown | null>;
}

export interface ClaudeTranscriptUsageOptions {
  configDir: string;
  cwd: string;
  sessionId: () => string | null | undefined;
  startedAtMs: number;
  now?: () => number;
  minPollIntervalMs?: number;
}

const DEFAULT_MIN_POLL_INTERVAL_MS = 5_000;
// One poll never reads more than this per file, so a huge backlog cannot stall
// the event relay; the next poll continues from where this one stopped.
const MAX_READ_BYTES_PER_POLL = 8 * 1024 * 1024;
const SCAN_INTERVAL_MS = 60_000;

/** Claude Code names a project directory after its cwd with every non-alphanumeric character as `-`. */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

type MessageUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Parse one transcript line; returns the assistant message id and its usage. */
export function parseClaudeTranscriptUsageLine(
  line: string,
  startedAtMs: number,
): { id: string; usage: MessageUsage } | null {
  if (!line.includes("\"usage\"")) return null;
  let entry: Record<string, unknown>;
  try {
    entry = record(JSON.parse(line));
  } catch {
    return null;
  }
  if (entry.type !== "assistant") return null;
  const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
  if (Number.isFinite(timestamp) && timestamp < startedAtMs) return null;
  const message = record(entry.message);
  const usage = record(message.usage);
  const id = typeof message.id === "string" && message.id ? message.id
    : typeof entry.uuid === "string" && entry.uuid ? entry.uuid : null;
  if (!id) return null;
  const parsed = {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
  };
  if (parsed.input + parsed.output + parsed.cacheRead + parsed.cacheWrite === 0) return null;
  return { id, usage: parsed };
}

type FileCursor = { offset: number; remainder: string };

export function createClaudeTranscriptUsageTracker(options: ClaudeTranscriptUsageOptions): ClaudeTranscriptUsageTracker {
  const now = options.now ?? Date.now;
  const minInterval = options.minPollIntervalMs ?? DEFAULT_MIN_POLL_INTERVAL_MS;
  const projectsDir = path.join(options.configDir, "projects");
  const cursors = new Map<string, FileCursor>();
  // Claude Code writes one line per content block, each repeating the message
  // usage; output grows across them. Keep the largest value per message id.
  const messages = new Map<string, MessageUsage>();
  let projectDir: string | null = null;
  let resolvedSessionId: string | null = null;
  let scannedSessionId: string | null = null;
  let lastScanAt = Number.NEGATIVE_INFINITY;
  let lastPollAt = Number.NEGATIVE_INFINITY;
  let cached: ClaudeTranscriptUsageBreakdown | null = null;
  let inFlight: Promise<ClaudeTranscriptUsageBreakdown | null> | null = null;

  async function exists(file: string): Promise<boolean> {
    try {
      return (await fs.stat(file)).isFile();
    } catch {
      return false;
    }
  }

  async function resolveProjectDir(sessionId: string): Promise<string | null> {
    if (projectDir && resolvedSessionId === sessionId) return projectDir;
    const expected = path.join(projectsDir, claudeProjectDirName(options.cwd));
    if (await exists(path.join(expected, `${sessionId}.jsonl`))) {
      projectDir = expected;
    } else {
      // Long cwd values are shortened by Claude Code; find the session by name.
      // The directory scan is bounded: at most once per interval per session.
      projectDir = null;
      if (scannedSessionId === sessionId && now() - lastScanAt < SCAN_INTERVAL_MS) return null;
      scannedSessionId = sessionId;
      lastScanAt = now();
      let entries: string[] = [];
      try {
        entries = await fs.readdir(projectsDir);
      } catch {
        return null;
      }
      for (const entry of entries) {
        if (await exists(path.join(projectsDir, entry, `${sessionId}.jsonl`))) {
          projectDir = path.join(projectsDir, entry);
          break;
        }
      }
    }
    resolvedSessionId = projectDir ? sessionId : null;
    return projectDir;
  }

  async function transcriptFiles(): Promise<string[]> {
    const sessionId = options.sessionId();
    if (!sessionId) return [];
    const dir = await resolveProjectDir(sessionId);
    if (!dir) return [];
    const files = [path.join(dir, `${sessionId}.jsonl`)];
    // Subagent (Task tool) calls are billed too and live beside the session.
    const subagents = path.join(dir, sessionId, "subagents");
    try {
      for (const name of (await fs.readdir(subagents)).sort()) {
        if (name.endsWith(".jsonl")) files.push(path.join(subagents, name));
      }
    } catch { /* no subagent transcripts */ }
    return files;
  }

  async function readNew(file: string): Promise<void> {
    let handle: FileHandle;
    try {
      handle = await fs.open(file, "r");
    } catch {
      return;
    }
    try {
      const size = (await handle.stat()).size;
      const cursor = cursors.get(file) ?? { offset: 0, remainder: "" };
      if (size < cursor.offset) {
        // Rewritten file: its lines are re-filtered by timestamp and id.
        cursor.offset = 0;
        cursor.remainder = "";
      }
      if (size === cursor.offset) {
        cursors.set(file, cursor);
        return;
      }
      const length = Math.min(size - cursor.offset, MAX_READ_BYTES_PER_POLL);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, cursor.offset);
      cursor.offset += bytesRead;
      const text = cursor.remainder + buffer.subarray(0, bytesRead).toString("utf8");
      const lines = text.split("\n");
      cursor.remainder = lines.pop() ?? "";
      cursors.set(file, cursor);
      for (const line of lines) {
        const parsed = parseClaudeTranscriptUsageLine(line, options.startedAtMs);
        if (!parsed) continue;
        const previous = messages.get(parsed.id);
        messages.set(parsed.id, previous ? {
          input: Math.max(previous.input, parsed.usage.input),
          output: Math.max(previous.output, parsed.usage.output),
          cacheRead: Math.max(previous.cacheRead, parsed.usage.cacheRead),
          cacheWrite: Math.max(previous.cacheWrite, parsed.usage.cacheWrite),
        } : parsed.usage);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  function total(): ClaudeTranscriptUsageBreakdown | null {
    if (messages.size === 0) return null;
    const sum = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 0 };
    for (const usage of messages.values()) {
      sum.inputTokens += usage.input;
      sum.outputTokens += usage.output;
      sum.cachedReadTokens += usage.cacheRead;
      sum.cachedWriteTokens += usage.cacheWrite;
    }
    sum.totalTokens = sum.inputTokens + sum.outputTokens + sum.cachedReadTokens + sum.cachedWriteTokens;
    return sum;
  }

  return {
    async prime() {
      try {
        for (const file of await transcriptFiles()) {
          try {
            cursors.set(file, { offset: (await fs.stat(file)).size, remainder: "" });
          } catch { /* created later; read from its start */ }
        }
      } catch { /* best effort: the timestamp floor still applies */ }
    },
    async poll({ force = false } = {}) {
      if (inFlight) return inFlight;
      if (!force && now() - lastPollAt < minInterval) return cached;
      lastPollAt = now();
      inFlight = (async () => {
        try {
          for (const file of await transcriptFiles()) await readNew(file);
          cached = total();
        } catch { /* transcript evidence is optional; keep the last value */ }
        return cached;
      })();
      try {
        return await inFlight;
      } finally {
        inFlight = null;
      }
    },
  };
}
