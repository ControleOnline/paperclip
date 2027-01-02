/**
 * agents-brain-community#696: issue references in a merged pull request.
 *
 * Recognised (title and body):
 * - closing/linking keywords: `Closes #12`, `fixes: owner/repo#12`,
 *   `Resolves https://github.com/owner/repo/issues/12`, `Refs #12`;
 * - a squash-style suffix: `fix: thing (#12)`.
 *
 * A bare `#12` without a keyword is not a reference. A number may be a pull
 * request; the caller drops those after reading the issue.
 */
export interface MergedPrRef {
  repository: string;
  number: number;
}

const KEYWORD = String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|references?|part of)`;
const TARGET = String.raw`(?:https?:\/\/[^\s/]+\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|(?:([\w.-]+\/[\w.-]+))?#(\d+))`;

export function mergedPrRefs(text: string, defaultRepository: string, owner: string): MergedPrRef[] {
  const out: MergedPrRef[] = [];
  const seen = new Set<string>();
  const push = (repository: string, raw: string) => {
    const number = Number(raw);
    if (!Number.isInteger(number) || number <= 0) return;
    const [repoOwner] = repository.split("/");
    if ((repoOwner ?? "").toLowerCase() !== owner.toLowerCase()) return;
    const key = `${repository.toLowerCase()}#${number}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ repository, number });
  };
  const keyword = new RegExp(String.raw`\b${KEYWORD}\s*:?\s+${TARGET}`, "gi");
  for (const m of text.matchAll(keyword)) {
    if (m[1] && m[2]) push(m[1], m[2]);
    else if (m[4]) push(m[3] ?? defaultRepository, m[4]);
  }
  for (const m of text.matchAll(/\((?:([\w.-]+\/[\w.-]+))?#(\d+)\)/g)) {
    if (m[2]) push(m[1] ?? defaultRepository, m[2]);
  }
  return out;
}
