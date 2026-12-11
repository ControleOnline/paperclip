import type { AcpSessionStore } from "acpx/runtime";

type SavedRecord = NonNullable<Awaited<ReturnType<AcpSessionStore["load"]>>>;

// Gemini streams its own retry notices ("[Retry 1/10] {...503...}") as thought
// chunks while the provider refuses the request. They are not a reply: the
// turn still dies without the CLI storing the conversation.
const RETRY_NOTICE = /^\s*\[Retry \d+\/\d+\]/;

function isRetryNotice(block: unknown): boolean {
  if (typeof block !== "object" || block === null) return false;
  const thinking = (block as { Thinking?: unknown }).Thinking;
  if (typeof thinking !== "object" || thinking === null) return false;
  const text = (thinking as { text?: unknown }).text;
  return typeof text === "string" && RETRY_NOTICE.test(text);
}

function isAgentReply(message: unknown): boolean {
  if (typeof message !== "object" || message === null || !("Agent" in message)) return false;
  const content = (message as { Agent?: { content?: unknown } }).Agent?.content;
  if (!Array.isArray(content) || content.length === 0) return true;
  return !content.every(isRetryNotice);
}

function hasAgentMessage(record: SavedRecord): boolean {
  const messages = (record as { messages?: unknown }).messages;
  return Array.isArray(messages) && messages.some(isAgentReply);
}

/**
 * A saved ACPX record whose provider session never answered holds no
 * conversation to resume. Gemini saves a conversation only when a turn
 * completes, so a run that died first (for example on a 503 or 429 right after
 * session/new) leaves a record pointing at a session id the CLI never stored:
 * every later session/load of it fails ("Invalid session identifier"), and
 * ACPX's same-session policy turns that into SESSION_RESUME_REQUIRED on every
 * following run. Mark such a record so ACPX opens a new provider session on the
 * next ensure. A record with any agent message is left unchanged, so a real
 * conversation is never dropped; an agent message made only of the provider's
 * own retry notices does not count as a reply.
 *
 * Returns true while the record is marked for reset, including when an earlier
 * run marked it but died before opening the new session (for example on an ACP
 * startup timeout): the caller must then still drop the stored resume id, or
 * the next run asks the provider to load the same unstored session again.
 */
export async function resetUnansweredSessionRecord(
  store: AcpSessionStore,
  sessionKey: string,
): Promise<boolean> {
  const record = await store.load(sessionKey);
  if (!record || hasAgentMessage(record)) return false;
  if (record.acpx?.reset_on_next_ensure === true) return true;
  await store.save({ ...record, acpx: { ...record.acpx, reset_on_next_ensure: true } });
  return true;
}
