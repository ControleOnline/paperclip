import { describe, expect, it } from "vitest";
import {
  extractClaudeLoginUrl,
  extractClaudeRetryNotBefore,
  isClaudePoisonedPreviousMessageIdError,
  matchClaudeUsageReset,
} from "./parse.js";

/**
 * ControleOnline fork (#75): characterization of the parse helpers whose
 * regexes were rewritten without polynomial backtracking. The expectations
 * were recorded from the original regexes on real Claude output; the rewrite
 * must keep every one of them.
 */
const NOW = new Date("2026-12-08T14:00:00Z");

const resetOutputs = [
  "Claude usage limit reached. Your limit resets 3pm (UTC).",
  "You've hit your limit · resets 2:30am (UTC)",
  "You've hit your session limit · resets 2am (UTC)",
  "You've hit your session limit · resets 4:30pm (America/Chicago)",
  "You've hit your session limit - resets at 4pm (America/Chicago).",
  "You've hit your 5-hour limit · resets 5:30pm (Europe/Bratislava)",
  "You've hit your weekly limit · resets Nov 12, 6pm (UTC)",
  "You're out of extra usage · resets 4pm (America/Chicago)",
  "Claude run failed: subtype=success: You've hit your limit · resets 2:30am (UTC)",
  "ACP agent reported a terminal limit failure.\nYou've hit your session limit · resets 2am (UTC)",
  "ACP agent reported a terminal limit failure.\nYou've hit your weekly limit · resets Nov 10, 3pm (UTC)",
  "Claude AI usage limit reached|1765213200",
  "5-hour limit reached ∙ resets 7pm",
  "Weekly limit reached · resets Dec 15, 9am (Europe/London)",
  "You've hit your limit · resets 11pm (Asia/Tokyo)\n\nUse /upgrade to increase your usage limit.",
  "Usage limit reached! Resets at 10:15 am",
  "You've hit your limit\tresets\t\t3pm\t(UTC)",
  "API Error: 529 overloaded_error",
];

const loginOutputs = [
  "Run `claude login` and complete sign-in at https://claude.ai/login, then retry.",
  "Please run `claude login`. Visit https://evil.example.com/claude-login?leak=SECRETQUERYmarker#SECRETFRAGmarker",
  "Open https://example.com/start!!! then https://console.anthropic.com/oauth/authorize?x=1).",
  "Login at https://platform.example.org/a/b?c=d'.",
  "No link here.",
];

const poisonedResults = [
  "API Error: 400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response (starts with `msg_`)",
  "400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response (starts with `msg_`)",
  "DIAGNOSTICS.PREVIOUS_MESSAGE_ID ... STARTS WITH `MSG_`",
  "diagnostics.previous_message_id: must be the id\n(starts with `msg_`)",
  "starts with `msg_` before diagnostics.previous_message_id",
  "API Error: 400 invalid request",
];

describe("parse regex characterization (#75)", () => {
  it("reads the same reset time from real usage-limit output", () => {
    expect(resetOutputs.map((errorMessage) => extractClaudeRetryNotBefore({ errorMessage }, NOW)?.toISOString() ?? null))
      .toMatchInlineSnapshot(`
        [
          "2026-12-08T15:00:00.000Z",
          "2026-12-09T02:30:00.000Z",
          "2026-12-09T02:00:00.000Z",
          "2026-12-08T22:30:00.000Z",
          "2026-12-08T22:00:00.000Z",
          "2026-12-08T16:30:00.000Z",
          "2026-11-12T18:00:00.000Z",
          "2026-12-08T22:00:00.000Z",
          "2026-12-09T02:30:00.000Z",
          "2026-12-09T02:00:00.000Z",
          "2026-11-10T15:00:00.000Z",
          null,
          "2026-12-08T19:00:00.000Z",
          "2026-12-15T09:00:00.000Z",
          "2026-12-09T14:00:00.000Z",
          "2026-12-09T10:15:00.000Z",
          "2026-12-08T15:00:00.000Z",
          null,
        ]
      `);
  });

  it("extracts the same login URL", () => {
    expect(loginOutputs.map((text) => extractClaudeLoginUrl(text))).toMatchInlineSnapshot(`
      [
        "https://claude.ai/login",
        "https://evil.example.com/claude-login",
        "https://console.anthropic.com/oauth/authorize",
        "https://platform.example.org/a/b",
        null,
      ]
    `);
  });

  it("detects the same poisoned previous_message_id errors", () => {
    expect(poisonedResults.map((result) => isClaudePoisonedPreviousMessageIdError({ result })))
      .toMatchInlineSnapshot(`
        [
          true,
          true,
          true,
          false,
          false,
          false,
        ]
      `);
  });
});

// The original patterns, kept here only as the oracle for the rewrite.
const ORIGINAL_RESET_RE =
  /(?:you(?:'|’)ve\s+hit\s+your\s+(?:[\w-]+\s+)?limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|extra\s+usage|usage\s+limit\s+reached|usage\s+cap\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|claude\s+usage\s+limit\s+reached)[\s\S]{0,120}?\bresets?\s+(?:at\s+)?([^\n()]+?)(?:\s*\(([^)]+)\))?(?:[.!]|\n|$)/i;
const ORIGINAL_POISONED_RE = /diagnostics\.previous_message_id.*starts with `msg_`/i;
const ORIGINAL_URL_TRAILING_RE = /[\])}.!,?;:'\"]+$/g;
const URL_RE = /(https?:\/\/[^\s'"`<>()[\]{};,!?]+[^\s'"`<>()[\]{};,!.?:]+)/gi;

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
function generate(random: () => number, tokens: readonly string[], maxTokens: number) {
  const count = Math.floor(random() * maxTokens);
  let text = "";
  for (let i = 0; i < count; i += 1) text += tokens[Math.floor(random() * tokens.length)];
  return text;
}

const RESET_TOKENS = [
  "You've hit your limit", "You’ve hit your weekly limit", "you've hit your limit limit", "session limit reached",
  "Session limit exceeded", "out of extra usage", "extra usage", "usage limit reached", "Usage cap reached",
  "5-hour limit reached", "5 hour limit reached", "weekly limit reached", "Claude usage limit reached",
  " resets ", "resets", "Resets", "reset", "RESET", "xresets", "_resets", " at ", "at", "AT", " ", "  ", "\t", "\t\t",
  "\n", "\r", " ", "3pm", "4:30pm", "Nov 12, 6pm", "2:30 am", "(", ")", "(UTC)", "(America/Chicago)", "()",
  ".", "!", "·", " - ", "|", "x", "Your limit ", "s", "a", "t",
];
const POISONED_TOKENS = [
  "diagnostics.previous_message_id", "DIAGNOSTICS.PREVIOUS_MESSAGE_ID", "diagnostics_previous_message_id",
  "starts with `msg_`", "STARTS WITH `MSG_`", "starts with msg_", ": must be the `id` ", "\n", "\r", " ",
  " ", "x", "(", ")", "`",
];
const URL_TOKENS = ["https://", "http://", "claude.ai", "auth.example.com", "/login", "?x=1", "#frag", ")", "]", "}",
  ".", "!", ",", "?", ";", ":", "'", '"', " ", "a", "anthropic", "-"];

describe("rewritten parse helpers match the original regexes (#75)", () => {
  it("finds the same reset clock and zone as the original pattern", () => {
    const random = seeded(75);
    const corpus = [...resetOutputs.map((text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join("\n"))];
    for (let i = 0; i < 20_000; i += 1) corpus.push(generate(random, RESET_TOKENS, 14));
    for (const text of corpus) {
      const original = text.match(ORIGINAL_RESET_RE);
      const expected = original ? { clock: original[1], zone: original[2] } : null;
      expect(matchClaudeUsageReset(text), JSON.stringify(text)).toEqual(expected);
    }
  }, 60_000);

  it("detects the same poisoned previous_message_id text as the original pattern", () => {
    const random = seeded(366);
    const corpus = [...poisonedResults];
    for (let i = 0; i < 10_000; i += 1) corpus.push(generate(random, POISONED_TOKENS, 8));
    for (const result of corpus) {
      const expected = ORIGINAL_POISONED_RE.test(result.trim());
      expect(isClaudePoisonedPreviousMessageIdError({ result }), JSON.stringify(result)).toBe(expected);
    }
  }, 60_000);

  it("extracts the same login URL as the original trailing-punctuation strip", () => {
    const random = seeded(205);
    const corpus = [...loginOutputs];
    for (let i = 0; i < 10_000; i += 1) corpus.push(generate(random, URL_TOKENS, 12));
    for (const text of corpus) {
      const urls = text.match(URL_RE);
      let expected: string | null = null;
      if (urls && urls.length > 0) {
        const cleaned = urls.map((url) => url.replace(ORIGINAL_URL_TRAILING_RE, ""));
        expected = cleaned.find((url) => url.includes("claude") || url.includes("anthropic") || url.includes("auth"))
          ?? cleaned[0] ?? null;
      }
      expect(extractClaudeLoginUrl(text), JSON.stringify(text)).toBe(expected);
    }
  }, 60_000);

  it("stays fast on the inputs that made the original patterns slow", () => {
    const started = Date.now();
    matchClaudeUsageReset(`extra usage resets ${"\t\t".repeat(50_000)}`);
    matchClaudeUsageReset(`${"usage limit reached resets (".repeat(5_000)}`);
    isClaudePoisonedPreviousMessageIdError({ result: "diagnostics.previous_message_id".repeat(20_000) });
    extractClaudeLoginUrl(`https://claude.ai/x${"!".repeat(100_000)}a`);
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 60_000);
});
