import type { UsageSummary } from "@paperclipai/adapter-utils";
import {
  asString,
  asNumber,
  asBoolean,
  parseObject,
  parseJson,
} from "@paperclipai/adapter-utils/server-utils";

// The legacy login-prompt markers. The Claude CLI prints these words when it
// asks the user to log in. The detector matches them against any probe output
// line, which includes the raw stdout and stderr. This scope is pre-existing.
const CLAUDE_LOGIN_PROMPT_RE =
  /(?:not\s+logged\s+in|please\s+log\s+in|please\s+run\s+(?:`?claude\s+login`?|\/login)|login\s+required|requires\s+login|unauthorized|authentication\s+required|invalid\s+api\s+key[\s\S]{0,120}(?:\/login|claude\s+login|log\s+in))/i;

// The token-failure markers. An assistant or model event can print these same
// words as ordinary prose, so the detector matches them only against the parsed
// terminal result fields of a failed run. See detectClaudeLoginRequired.
const CLAUDE_AUTH_TOKEN_FAILURE_RE =
  /(?:authentication[_\s-](?:failed|error)|failed\s+to\s+authenticate|invalid\s+bearer\s+token|(?:invalid|expired|revoked)[\s\S]{0,40}(?:bearer|oauth|access)\s+token|(?:bearer|oauth|access)\s+token[\s\S]{0,40}(?:is\s+)?(?:invalid|expired|revoked))/i;
const URL_RE = /(https?:\/\/[^\s'"`<>()[\]{};,!?]+[^\s'"`<>()[\]{};,!.?:]+)/gi;

const CLAUDE_TRANSIENT_UPSTREAM_RE =
  /(?:rate[-\s]?limit(?:ed)?|rate_limit_error|too\s+many\s+requests|\b429\b|overloaded(?:_error)?|server\s+overloaded|service\s+unavailable|\b503\b|\b529\b|high\s+demand|try\s+again\s+later|temporarily\s+unavailable|throttl(?:ed|ing)|throttlingexception|servicequotaexceededexception|out\s+of\s+extra\s+usage|extra\s+usage\b|claude\s+usage\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|usage\s+limit\s+reached|usage\s+cap\s+reached)/i;
const CLAUDE_PROVIDER_QUOTA_RE =
  /(?:you(?:'|’)ve\s+hit\s+your\s+(?:[\w-]+\s+)?limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|extra\s+usage\b|claude\s+usage\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|usage\s+limit\s+reached|usage\s+cap\s+reached|servicequotaexceededexception)/i;
const CLAUDE_MODEL_NOT_FOUND_RE =
  /(?:\b404\b[\s\S]{0,120})?(?:model[\s_-]*(?:not[\s_-]*found|does not exist|unknown|invalid)|unknown[\s_-]*model)/i;
// ControleOnline fork (#75): only the limit wording is a regex. What follows
// ("... resets <clock> (<zone>)") is matched by matchClaudeUsageReset, which
// keeps the original pattern's result without its polynomial backtracking:
// /<limit wording>[\s\S]{0,120}?\bresets?\s+(?:at\s+)?([^\n()]+?)(?:\s*\(([^)]+)\))?(?:[.!]|\n|$)/i
const CLAUDE_EXTRA_USAGE_LIMIT_RE =
  /(?:you(?:'|’)ve\s+hit\s+your\s+(?:[\w-]+\s+)?limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|extra\s+usage|usage\s+limit\s+reached|usage\s+cap\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|claude\s+usage\s+limit\s+reached)/gi;
const RESET_GAP_MAX_CHARS = 120;

/**
 * Sum the per-model usage ledger from a Claude CLI result event. The result
 * event's top-level `usage` reflects only the main-loop message chain, so it
 * undercounts output tokens whenever subagents or sidechains ran; `modelUsage`
 * is the CLI's authoritative per-model accounting (it is what backs /cost).
 * Cache-creation tokens are billed prompt tokens, so they count as input.
 */
export function claudeModelUsageTotals(modelUsage: unknown): UsageSummary | null {
  const byModel = parseObject(modelUsage);
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let sawEntry = false;
  for (const value of Object.values(byModel)) {
    const entry = parseObject(value);
    if (Object.keys(entry).length === 0) continue;
    sawEntry = true;
    inputTokens += asNumber(entry.inputTokens, 0) + asNumber(entry.cacheCreationInputTokens, 0);
    outputTokens += asNumber(entry.outputTokens, 0);
    cachedInputTokens += asNumber(entry.cacheReadInputTokens, 0);
  }
  if (!sawEntry) return null;
  return { inputTokens, outputTokens, cachedInputTokens };
}

export function claudeModelReceipts(modelUsage: unknown) {
  const entries = Object.entries(parseObject(modelUsage));
  if (!entries.length) return undefined;
  const receipts = entries.map(([model, raw]) => {
    const entry = parseObject(raw);
    const usage = claudeModelUsageTotals({ [model]: entry });
    const costUsd = entry.costUSD;
    return usage && typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? { model, usage, costUsd } : null;
  });
  return receipts.every((part) => part !== null) ? receipts : undefined;
}

export function parseClaudeStreamJson(stdout: string) {
  return createClaudeStreamParser()(stdout);
}

/** Consume complete JSONL records once, retaining protocol accounting state. */
export function createClaudeStreamParser() {
  let sessionId: string | null = null;
  let model = "";
  let finalResult: Record<string, unknown> | null = null;
  const assistantTexts: string[] = [];
  const messageUsage = new Map<string, UsageSummary>();
  let anonymousMessage = 0;
  const observedTotals = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

  return (stdout: string) => {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const event = parseJson(line);
      if (!event) continue;

      const type = asString(event.type, "");
      if (type === "system" && asString(event.subtype, "") === "init") {
        sessionId = asString(event.session_id, sessionId ?? "") || sessionId;
        model = asString(event.model, model);
        continue;
      }

      if (type === "assistant") {
        sessionId = asString(event.session_id, sessionId ?? "") || sessionId;
        const message = parseObject(event.message);
        const observed = parseObject(message.usage);
        if (Object.keys(observed).length > 0) {
          const key = asString(message.id, "") || `anonymous:${anonymousMessage++}`;
          const previous = messageUsage.get(key);
          const next = {
            inputTokens: Math.max(previous?.inputTokens ?? 0, asNumber(observed.input_tokens, 0) + asNumber(observed.cache_creation_input_tokens, 0)),
            cachedInputTokens: Math.max(previous?.cachedInputTokens ?? 0, asNumber(observed.cache_read_input_tokens, 0)),
            outputTokens: Math.max(previous?.outputTokens ?? 0, asNumber(observed.output_tokens, 0)),
          };
          observedTotals.inputTokens += next.inputTokens - (previous?.inputTokens ?? 0);
          observedTotals.outputTokens += next.outputTokens - (previous?.outputTokens ?? 0);
          observedTotals.cachedInputTokens += next.cachedInputTokens - (previous?.cachedInputTokens ?? 0);
          messageUsage.set(key, next);
        }
        const content = Array.isArray(message.content) ? message.content : [];
        for (const entry of content) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
          const block = entry as Record<string, unknown>;
          if (asString(block.type, "") === "text") {
            const text = asString(block.text, "");
            if (text) assistantTexts.push(text);
          }
        }
        continue;
      }

      if (type === "result") {
        finalResult = event;
        sessionId = asString(event.session_id, sessionId ?? "") || sessionId;
      }
    }

    if (!finalResult) {
      return {
        sessionId,
        model,
        costUsd: null as number | null,
        usage: messageUsage.size ? { ...observedTotals } : null,
        usageBasis: "per_run" as const,
        summary: assistantTexts.join("\n\n").trim(),
        resultJson: null as Record<string, unknown> | null,
      };
    }

    const modelUsageTotals = claudeModelUsageTotals(finalResult.modelUsage);
    const usageObj = parseObject(finalResult.usage);
    const usage: UsageSummary = modelUsageTotals ?? {
      inputTokens: asNumber(usageObj.input_tokens, 0) + asNumber(usageObj.cache_creation_input_tokens, 0),
      cachedInputTokens: asNumber(usageObj.cache_read_input_tokens, 0),
      outputTokens: asNumber(usageObj.output_tokens, 0),
    };
    const costRaw = finalResult.total_cost_usd;
    const costUsd = typeof costRaw === "number" && Number.isFinite(costRaw) ? costRaw : null;
    const summary = asString(finalResult.result, assistantTexts.join("\n\n")).trim();

    return {
      sessionId,
      model,
      costUsd,
      usage,
      // modelUsage covers exactly this CLI invocation, so mark it per-run to
      // keep the server from applying its session-cumulative delta heuristic.
      usageBasis: "per_run" as const,
      summary,
      resultJson: finalResult,
    };
  };
}

function extractClaudeErrorMessages(parsed: Record<string, unknown>): string[] {
  const raw = Array.isArray(parsed.errors) ? parsed.errors : [];
  const messages: string[] = [];

  for (const entry of raw) {
    if (typeof entry === "string") {
      const msg = entry.trim();
      if (msg) messages.push(msg);
      continue;
    }

    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }

    const obj = entry as Record<string, unknown>;
    const msg = asString(obj.message, "") || asString(obj.error, "") || asString(obj.code, "");
    if (msg) {
      messages.push(msg);
      continue;
    }

    try {
      messages.push(JSON.stringify(obj));
    } catch {
      // skip non-serializable entry
    }
  }

  return messages;
}

const URL_TRAILING_PUNCTUATION = new Set(["]", ")", "}", ".", "!", ",", "?", ";", ":", "'", '"']);

/** Drops trailing punctuation, as `.replace(/[\])}.!,?;:'"]+$/g, "")` did, in one linear pass. */
function stripUrlTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && URL_TRAILING_PUNCTUATION.has(url[end - 1]!)) end -= 1;
  return url.slice(0, end);
}

export function extractClaudeLoginUrl(text: string): string | null {
  const match = text.match(URL_RE);
  if (!match || match.length === 0) return null;
  for (const rawUrl of match) {
    const cleaned = stripUrlTrailingPunctuation(rawUrl);
    if (cleaned.includes("claude") || cleaned.includes("anthropic") || cleaned.includes("auth")) {
      return cleaned;
    }
  }
  return match[0] === undefined ? null : stripUrlTrailingPunctuation(match[0]);
}

// Collect the parsed terminal result fields that carry an auth failure. The
// CLI writes the token-failure text to the result event, so the detector reads
// the result string, the top-level error field, and the errors array. It never
// reads the raw stdout, so an assistant event cannot inject a token marker.
function collectClaudeTerminalText(parsed: Record<string, unknown>): string {
  return [
    asString(parsed.result, ""),
    asString(parsed.error, ""),
    ...extractClaudeErrorMessages(parsed),
  ]
    .map((field) => field.trim())
    .filter(Boolean)
    .join("\n");
}

// Report whether the parsed terminal result marks the run as an auth failure.
// The token-failure markers apply only to a failed run. A successful probe
// whose answer text repeats an auth phrase does not classify as login required.
function claudeResultIndicatesAuthFailure(parsed: Record<string, unknown>): boolean {
  if (asBoolean(parsed.is_error, false)) return true;
  const subtype = asString(parsed.subtype, "").trim().toLowerCase();
  if (subtype.startsWith("error")) return true;
  const status =
    asNumber(parsed.api_error_status, 0) || asNumber(parsed.error_status, 0);
  if (status === 401 || status === 403) return true;
  if (asString(parsed.error, "").trim()) return true;
  return extractClaudeErrorMessages(parsed).length > 0;
}

export function detectClaudeLoginRequired(input: {
  parsed: Record<string, unknown> | null;
  stdout: string;
  stderr: string;
}): { requiresLogin: boolean; loginUrl: string | null } {
  const parsed = input.parsed ?? null;
  const resultText = asString(parsed?.result, "").trim();

  // The legacy login-prompt markers keep their broad scope. They match against
  // every output line, which includes the parsed result, the parsed errors, and
  // the raw stdout and stderr.
  const promptLines = [resultText, ...extractClaudeErrorMessages(parsed ?? {}), input.stdout, input.stderr]
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const loginPrompt = promptLines.some((line) => CLAUDE_LOGIN_PROMPT_RE.test(line));

  // The token-failure markers match only against the parsed terminal fields of
  // a failed run. The raw stdout is untrusted, so a model that prints a token
  // phrase, or a successful run that repeats one, does not flip the classifier.
  const tokenFailure =
    parsed !== null &&
    claudeResultIndicatesAuthFailure(parsed) &&
    CLAUDE_AUTH_TOKEN_FAILURE_RE.test(collectClaudeTerminalText(parsed));

  return {
    requiresLogin: loginPrompt || tokenFailure,
    loginUrl: extractClaudeLoginUrl([input.stdout, input.stderr].join("\n")),
  };
}

export function describeClaudeFailure(parsed: Record<string, unknown>): string | null {
  const subtype = asString(parsed.subtype, "");
  const resultText = asString(parsed.result, "").trim();
  const errors = extractClaudeErrorMessages(parsed);

  let detail = resultText;
  if (!detail && errors.length > 0) {
    detail = errors[0] ?? "";
  }

  const parts = ["Claude run failed"];
  if (subtype) parts.push(`subtype=${subtype}`);
  if (detail) parts.push(detail);
  return parts.length > 1 ? parts.join(": ") : null;
}

export function isClaudeModelNotFoundError(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const parsed = input.parsed ?? null;
  const messages = [
    input.errorMessage ?? "",
    input.stdout ?? "",
    input.stderr ?? "",
    parsed ? asString(parsed.result, "") : "",
    ...(parsed ? extractClaudeErrorMessages(parsed) : []),
  ];
  return messages.some((message) => CLAUDE_MODEL_NOT_FOUND_RE.test(message));
}

export function isClaudeMaxTurnsResult(parsed: Record<string, unknown> | null | undefined): boolean {
  if (!parsed) return false;

  const subtype = asString(parsed.subtype, "").trim().toLowerCase();
  if (subtype === "error_max_turns") return true;

  const structuredStopReasons = [
    parsed.stop_reason,
    parsed.stopReason,
    parsed.error_code,
    parsed.errorCode,
  ].map((value) => asString(value, "").trim().toLowerCase());

  return structuredStopReasons.some((reason) =>
    reason === "max_turns" ||
    reason === "max_turns_exhausted" ||
    reason === "turn_limit" ||
    reason === "turn_limit_exhausted",
  );
}

export function isClaudeRefusalResult(parsed: Record<string, unknown> | null | undefined): boolean {
  if (!parsed) return false;

  // A policy refusal exits the CLI cleanly (exitCode=0, is_error=false), so it
  // must be detected from the structured fields rather than the failure flag.
  const subtype = asString(parsed.subtype, "").trim().toLowerCase();
  if (subtype === "model_refusal" || subtype === "refusal") return true;

  const structuredStopReasons = [
    parsed.stop_reason,
    parsed.stopReason,
    parsed.error_code,
    parsed.errorCode,
  ].map((value) => asString(value, "").trim().toLowerCase());

  return structuredStopReasons.some((reason) => reason === "refusal");
}

export function isClaudeUnknownSessionError(parsed: Record<string, unknown>): boolean {
  const resultText = asString(parsed.result, "").trim();
  const allMessages = [resultText, ...extractClaudeErrorMessages(parsed)]
    .map((msg) => msg.trim())
    .filter(Boolean);

  return allMessages.some((msg) =>
    /no conversation found with session id|unknown session|session .* not found|not a valid UUID|--resume requires a valid session|is not a UUID|does not match any session title/i.test(
      msg,
    ),
  );
}

export function isClaudePoisonedPreviousMessageIdError(parsed: Record<string, unknown>): boolean {
  const resultText = asString(parsed.result, "").trim();
  const allMessages = [resultText, ...extractClaudeErrorMessages(parsed)]
    .map((msg) => msg.trim())
    .filter(Boolean);

  return allMessages.some(hasPoisonedPreviousMessageIdText);
}

const ASCII_UPPER_RE = /[A-Z]/g;
const POISONED_ID_FIELD = "diagnostics.previous_message_id";
const POISONED_ID_HINT = "starts with `msg_`";

/**
 * ControleOnline fork (#75): `/diagnostics\.previous_message_id.*starts with `msg_`/i`
 * without its polynomial backtracking. `.` stops at line terminators, so both
 * parts must sit on one line, the field first.
 */
function hasPoisonedPreviousMessageIdText(msg: string): boolean {
  for (const line of msg.split(/[\n\r\u2028\u2029]/)) {
    const lower = line.replace(ASCII_UPPER_RE, (c) => c.toLowerCase());
    const field = lower.indexOf(POISONED_ID_FIELD);
    if (field >= 0 && lower.indexOf(POISONED_ID_HINT, field + POISONED_ID_FIELD.length) >= 0) return true;
  }
  return false;
}

export function isClaudeImageProcessingError(parsed: Record<string, unknown>): boolean {
  const resultText = asString(parsed.result, "").trim();
  const allMessages = [resultText, ...extractClaudeErrorMessages(parsed)]
    .map((msg) => msg.trim())
    .filter(Boolean);

  return allMessages.some((msg) =>
    /could not process image/i.test(msg),
  );
}

function buildClaudeTransientHaystack(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): string {
  const parsed = input.parsed ?? null;
  const resultText = parsed ? asString(parsed.result, "") : "";
  const parsedErrors = parsed ? extractClaudeErrorMessages(parsed) : [];
  return [
    input.errorMessage ?? "",
    resultText,
    ...parsedErrors,
    input.stdout ?? "",
    input.stderr ?? "",
  ]
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function readTimeZoneParts(date: Date, timeZone: string) {
  const values = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    year: Number.parseInt(values.get("year") ?? "", 10),
    month: Number.parseInt(values.get("month") ?? "", 10),
    day: Number.parseInt(values.get("day") ?? "", 10),
    hour: Number.parseInt(values.get("hour") ?? "", 10),
    minute: Number.parseInt(values.get("minute") ?? "", 10),
  };
}

function normalizeResetTimeZone(timeZoneHint: string | null | undefined): string | null {
  const normalized = timeZoneHint?.trim();
  if (!normalized) return null;
  if (/^(?:utc|gmt)$/i.test(normalized)) return "UTC";

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(new Date(0));
    return normalized;
  } catch {
    return null;
  }
}

function dateFromTimeZoneWallClock(input: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  timeZone: string;
}): Date | null {
  let candidate = new Date(Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0));
  const targetUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = readTimeZoneParts(candidate, input.timeZone);
    const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
    const offsetMs = targetUtc - actualUtc;
    if (offsetMs === 0) break;
    candidate = new Date(candidate.getTime() + offsetMs);
  }

  const verified = readTimeZoneParts(candidate, input.timeZone);
  if (
    verified.year !== input.year ||
    verified.month !== input.month ||
    verified.day !== input.day ||
    verified.hour !== input.hour ||
    verified.minute !== input.minute
  ) {
    return null;
  }

  return candidate;
}

function nextClockTimeInTimeZone(input: {
  now: Date;
  hour: number;
  minute: number;
  timeZoneHint: string;
}): Date | null {
  const timeZone = normalizeResetTimeZone(input.timeZoneHint);
  if (!timeZone) return null;

  const nowParts = readTimeZoneParts(input.now, timeZone);
  let retryAt = dateFromTimeZoneWallClock({
    year: nowParts.year,
    month: nowParts.month,
    day: nowParts.day,
    hour: input.hour,
    minute: input.minute,
    timeZone,
  });
  if (!retryAt) return null;

  if (retryAt.getTime() <= input.now.getTime()) {
    const nextDay = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1, 0, 0, 0, 0));
    retryAt = dateFromTimeZoneWallClock({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: input.hour,
      minute: input.minute,
      timeZone,
    });
  }

  return retryAt;
}

const RESET_MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
/** A dated reset is never further away than this (the weekly limit is 7 days). */
const MAX_DATED_RESET_AHEAD_MS = 45 * 24 * 60 * 60_000;

/**
 * ControleOnline fork (#88): the calendar date that opens a weekly-limit reset,
 * "Dec 14, 12am" or "December 14 at 12:30pm". `text` is already collapsed to
 * single spaces, so every separator below is one literal space.
 */
function splitClaudeResetDate(text: string): { month: number; day: number; clock: string } | null {
  const match = text.match(/^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (?:at )?(\d.*)$/i);
  if (!match) return null;
  const name = (match[1] ?? "").toLowerCase();
  // "Dec", "December" and "Sept"; never a word such as "Decide".
  const month = RESET_MONTHS.findIndex((full) => full.startsWith(name));
  if (month < 0) return null;
  const day = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  return { month, day, clock: match[3] ?? "" };
}

/** The occurrence of a wall-clock date nearest `now`, in `timeZone` or local time. */
function nearestDatedReset(input: {
  now: Date;
  month: number;
  day: number;
  hour: number;
  minute: number;
  timeZone: string | null;
}): Date | null {
  const { now, month, day, hour, minute, timeZone } = input;
  const year = timeZone ? readTimeZoneParts(now, timeZone).year : now.getFullYear();
  const candidates: Date[] = [];
  for (const candidateYear of [year - 1, year, year + 1]) {
    let candidate: Date | null;
    if (timeZone) {
      candidate = dateFromTimeZoneWallClock({ year: candidateYear, month: month + 1, day, hour, minute, timeZone });
    } else {
      candidate = new Date(candidateYear, month, day, hour, minute, 0, 0);
      // Reject dates that overflow, such as Nov 31.
      if (candidate.getMonth() !== month || candidate.getDate() !== day) candidate = null;
    }
    if (candidate) candidates.push(candidate);
  }
  if (candidates.length === 0) return null;
  const distance = (date: Date) => Math.abs(date.getTime() - now.getTime());
  const nearest = candidates.reduce((best, candidate) => (distance(candidate) < distance(best) ? candidate : best));
  return nearest.getTime() > now.getTime() + MAX_DATED_RESET_AHEAD_MS ? null : nearest;
}

function parseClaudeResetClockTime(clockText: string, now: Date, timeZoneHint?: string | null): Date | null {
  const collapsed = clockText.trim().replace(/\s+/g, " ");
  const dated = splitClaudeResetDate(collapsed);
  const normalized = dated ? dated.clock : collapsed;
  const match = normalized.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?/i);
  if (!match) return null;

  const hour12 = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour24 = hour12 % 12;
  if ((match[3] ?? "").toLowerCase() === "p") hour24 += 12;

  if (dated) {
    // A weekly limit names its reset day: read it in the stated zone when it
    // is one, so the wait lasts until that date instead of the next clock time.
    const timeZone = timeZoneHint ? normalizeResetTimeZone(timeZoneHint) : null;
    return nearestDatedReset({ now, month: dated.month, day: dated.day, hour: hour24, minute, timeZone });
  }

  if (timeZoneHint) {
    const explicitRetryAt = nextClockTimeInTimeZone({
      now,
      hour: hour24,
      minute,
      timeZoneHint,
    });
    if (explicitRetryAt) return explicitRetryAt;
  }

  const retryAt = new Date(now);
  retryAt.setHours(hour24, minute, 0, 0);
  if (retryAt.getTime() <= now.getTime()) {
    retryAt.setDate(retryAt.getDate() + 1);
  }
  return retryAt;
}

export function extractClaudeRetryNotBefore(
  input: {
    parsed?: Record<string, unknown> | null;
    stdout?: string | null;
    stderr?: string | null;
    errorMessage?: string | null;
  },
  now = new Date(),
): Date | null {
  const haystack = buildClaudeTransientHaystack(input);
  const match = matchClaudeUsageReset(haystack);
  if (!match) return null;
  return parseClaudeResetClockTime(match.clock, now, match.zone);
}

const WHITESPACE_CHAR_RE = /\s/;
const isWhitespace = (c: string | undefined) => c !== undefined && WHITESPACE_CHAR_RE.test(c);
const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isClockChar = (c: string | undefined) => c !== undefined && c !== "\n" && c !== "(" && c !== ")";
const isAsciiLetter = (c: string | undefined, letter: string) => c !== undefined && c.toLowerCase() === letter && /[a-z]/i.test(c);

/**
 * ControleOnline fork (#75): the first "<limit wording> ... resets <clock>
 * (<zone>)" in `text`, with the result of the original regex
 * /<limit wording>[\s\S]{0,120}?\bresets?\s+(?:at\s+)?([^\n()]+?)(?:\s*\(([^)]+)\))?(?:[.!]|\n|$)/i
 * (clock = group 1, zone = group 2). It tries the same alternatives in the same
 * order, but remembers what it already ruled out, so it runs in linear time.
 */
export function matchClaudeUsageReset(text: string): { clock: string; zone: string | undefined } | null {
  const n = text.length;
  type Found = { clock: string; zone: string | undefined };
  // Built on the first limit wording found: for each end t of a clock, the
  // first end at or after t that closes, so each clock start is O(1).
  let firstClose: Int32Array | null = null;
  const zoneAt = new Map<number, string | undefined>();
  const build = () => {
    const nextNonWs = new Int32Array(n + 1);
    const nextParen = new Int32Array(n + 2);
    nextNonWs[n] = n;
    nextParen[n] = -1;
    nextParen[n + 1] = -1;
    for (let i = n - 1; i >= 0; i -= 1) {
      nextNonWs[i] = isWhitespace(text[i]) ? nextNonWs[i + 1]! : i;
      nextParen[i] = text[i] === ")" ? i : nextParen[i + 1]!;
    }
    // Terminator after the clock: [.!], a newline, or the end of the text.
    const isEnd = (t: number) => t === n || text[t] === "." || text[t] === "!" || text[t] === "\n";
    const good = new Int32Array(n + 2).fill(-1);
    for (let t = n; t >= 1; t -= 1) {
      // \s*\(([^)]+)\) then the terminator; else the terminator right away.
      const u = nextNonWs[t]!;
      let closes = false;
      if (text[u] === "(") {
        const paren = nextParen[u + 1]!;
        if (paren > u + 1 && isEnd(paren + 1)) {
          closes = true;
          zoneAt.set(t, text.slice(u + 1, paren));
        }
      }
      if (!closes && isEnd(t)) {
        closes = true;
        zoneAt.set(t, undefined);
      }
      // A clock ending at t + 1 or later also covers text[t].
      good[t] = closes ? t : (t < n && isClockChar(text[t]) ? good[t + 1]! : -1);
    }
    firstClose = good;
  };
  // The lazy clock ([^\n()]+?) starting at r: its first end that closes.
  const clockAt = (r: number): Found | null => {
    if (r >= n || !isClockChar(text[r])) return null;
    const t = firstClose![r + 1]!;
    return t < 0 ? null : { clock: text.slice(r, t), zone: zoneAt.get(t) };
  };
  // \s+(?:at\s+)? then the clock, after "reset"/"resets" ending at p.
  const afterReset = (p: number): Found | null => {
    let k = 0;
    while (isWhitespace(text[p + k])) k += 1;
    if (k === 0) return null;
    for (let w = k; w >= 1; w -= 1) {
      const q = p + w;
      if (w === k && isAsciiLetter(text[q], "a") && isAsciiLetter(text[q + 1], "t")) {
        let m = 0;
        while (isWhitespace(text[q + 2 + m])) m += 1;
        for (let mm = m; mm >= 1; mm -= 1) {
          const found = clockAt(q + 2 + mm);
          if (found) return found;
        }
      }
      const found = clockAt(q);
      if (found) return found;
    }
    return null;
  };
  // \bresets? at j.
  const resetMemo = new Map<number, Found | null>();
  const resetAt = (j: number): Found | null => {
    const known = resetMemo.get(j);
    if (known !== undefined) return known;
    let result: Found | null = null;
    if (!isWordChar(text[j - 1]) && "reset".split("").every((letter, i) => isAsciiLetter(text[j + i], letter))) {
      if (isAsciiLetter(text[j + 5], "s")) result = afterReset(j + 6);
      if (!result) result = afterReset(j + 5);
    }
    resetMemo.set(j, result);
    return result;
  };

  const limit = new RegExp(CLAUDE_EXTRA_USAGE_LIMIT_RE.source, CLAUDE_EXTRA_USAGE_LIMIT_RE.flags);
  for (let match = limit.exec(text); match; match = limit.exec(text)) {
    if (!firstClose) build();
    const end = match.index + match[0].length;
    for (let j = end; j <= Math.min(end + RESET_GAP_MAX_CHARS, n); j += 1) {
      const found = resetAt(j);
      if (found) return found;
    }
    limit.lastIndex = match.index + 1;
  }
  return null;
}

export function isClaudeTransientUpstreamError(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const parsed = input.parsed ?? null;
  // Deterministic failures are handled by their own classifiers.
  if (parsed && (isClaudeMaxTurnsResult(parsed) || isClaudeUnknownSessionError(parsed) || isClaudePoisonedPreviousMessageIdError(parsed) || isClaudeImageProcessingError(parsed))) {
    return false;
  }
  const loginMeta = detectClaudeLoginRequired({
    parsed,
    stdout: input.stdout ?? "",
    stderr: input.stderr ?? "",
  });
  if (loginMeta.requiresLogin) return false;

  const haystack = buildClaudeTransientHaystack(input);
  if (!haystack) return false;
  if (isClaudeProviderQuotaError(input)) return false;
  return CLAUDE_TRANSIENT_UPSTREAM_RE.test(haystack);
}

export function isClaudeProviderQuotaError(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const parsed = input.parsed ?? null;
  if (parsed && (isClaudeMaxTurnsResult(parsed) || isClaudeUnknownSessionError(parsed) || isClaudePoisonedPreviousMessageIdError(parsed) || isClaudeImageProcessingError(parsed))) {
    return false;
  }
  const loginMeta = detectClaudeLoginRequired({
    parsed,
    stdout: input.stdout ?? "",
    stderr: input.stderr ?? "",
  });
  if (loginMeta.requiresLogin) return false;

  const haystack = buildClaudeTransientHaystack(input);
  if (!haystack) return false;
  return CLAUDE_PROVIDER_QUOTA_RE.test(haystack);
}
