import type { AcpSessionStore } from "acpx/runtime";

type SavedRecord = NonNullable<Awaited<ReturnType<AcpSessionStore["load"]>>>;

function hasAgentMessage(record: SavedRecord): boolean {
  const messages = (record as { messages?: unknown }).messages;
  return Array.isArray(messages) && messages.some(
    (message) => typeof message === "object" && message !== null && "Agent" in message,
  );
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
 * conversation is never dropped.
 *
 * Returns true when the record was marked for reset.
 */
export async function resetUnansweredSessionRecord(
  store: AcpSessionStore,
  sessionKey: string,
): Promise<boolean> {
  const record = await store.load(sessionKey);
  if (!record || record.acpx?.reset_on_next_ensure === true) return false;
  if (hasAgentMessage(record)) return false;
  await store.save({ ...record, acpx: { ...record.acpx, reset_on_next_ensure: true } });
  return true;
}
