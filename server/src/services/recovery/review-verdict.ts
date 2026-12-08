export type ReviewVerdict = "approved" | "rejected";

const APPROVED = /\b(aprovad[oa]|approved?|aceit[oa]|accepted)\b/u;
const REJECTED = /\b(rejeitad[oa]|recusad[oa]|reprovad[oa]|rejected|reject|changes requested)\b/u;

/**
 * Reads a structured review verdict from a comment, such as `Veredito: aprovado`,
 * `**Verdict:** rejected` or a `| Veredito | aprovado |` table row. Returns null
 * when there is no verdict line or the lines disagree, so a template that lists
 * both options is never read as a decision.
 */
export function parseReviewVerdict(body: string | null | undefined): ReviewVerdict | null {
  if (!body) return null;
  const found = new Set<ReviewVerdict>();
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/[*_`|>#:\-.]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
    const match = /^(?:veredito|verdict) (.+)$/.exec(line);
    if (!match) continue;
    if (APPROVED.test(match[1]!)) found.add("approved");
    if (REJECTED.test(match[1]!)) found.add("rejected");
  }
  return found.size === 1 ? [...found][0]! : null;
}
