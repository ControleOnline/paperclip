/**
 * paperclip#384: a dependency inherits the admission priority of the work it unblocks.
 *
 * The admission orders candidates by stage, then by admission.priority. A
 * blocker without a priority label (api-platform-users#108) used to wait at
 * the end of its stage while the p0 item it unblocks (ui-login#85, gates
 * complete, RC frozen) sat idle all day. Here a blocker takes the lowest rank
 * among the issues it blocks; when one of them is already waiting to ship
 * (gates complete or In Review), the blocker jumps ahead of every other card
 * of its stage (rank WAITING_RANK, below the first admission.priority entry).
 *
 * Pure: the engine collects the edges (native blocked_by, sub-issues and the
 * agents' textual marks) and applies the ranks.
 */

/** Rank of a blocker whose dependent already waits to ship: ahead of every priority. */
export const WAITING_RANK = -1;

export interface IssueRef {
  repository: string;
  number: number;
}

export function refKey(ref: IssueRef): string {
  return `${ref.repository.toLowerCase()}#${ref.number}`;
}

export interface DependencyNode {
  key: string;
  /** Own rank in admission.priority (lower first). */
  rank: number;
  /** The issue waits to ship: gates complete or In Review. */
  waiting: boolean;
}

/** blocker key -> keys of the issues it blocks. */
export type BlockingEdges = Map<string, Set<string>>;

export function addEdge(edges: BlockingEdges, blocker: string, dependent: string): void {
  if (blocker === dependent) return;
  const set = edges.get(blocker) ?? new Set<string>();
  set.add(dependent);
  edges.set(blocker, set);
}

/**
 * Effective rank of every node: min(own rank, rank inherited from each issue
 * it blocks). A waiting dependent hands down WAITING_RANK. Transitive (a
 * blocker of a blocker inherits too) and cycle-safe: ranks only decrease and
 * are bounded below, so the loop reaches a fixed point.
 */
export function inheritedRanks(nodes: DependencyNode[], edges: BlockingEdges): Map<string, number> {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const effective = new Map(nodes.map((n) => [n.key, n.rank]));
  const handedDown = (key: string): number | undefined => {
    const node = byKey.get(key);
    if (!node) return undefined;
    return node.waiting ? WAITING_RANK : effective.get(key);
  };
  for (let pass = 0, changed = true; changed && pass <= nodes.length; pass += 1) {
    changed = false;
    for (const [blocker, dependents] of edges) {
      const current = effective.get(blocker);
      if (current === undefined) continue;
      let best = current;
      for (const dependent of dependents) {
        const rank = handedDown(dependent);
        if (rank !== undefined && rank < best) best = rank;
      }
      if (best < current) {
        effective.set(blocker, best);
        changed = true;
      }
    }
  }
  return effective;
}

// An agent declares a wait on another issue: "Depende de owner/repo#N",
// "Bloqueado por", "Blocked by", "Depends on", "Production stays on hold until
// X", "no production before X", "aguarda X". The reference must follow the
// mark on the same line, so a stray mention elsewhere is not a dependency.
const MARK = /(depende(?:ndo)? d[eao]s?|bloquead[oa] (?:por|pel[oa])|blocked (?:by|on)|depends on|waiting (?:for|on)|on hold until|no production before|aguard(?:a|ando))/i;
const REF = /(?:https:\/\/github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)(?:#|\/issues\/)(\d+)\b/g;
const WINDOW = 160;

/** The issues the text declares this one waits on (owner-qualified refs only). */
export function parseDependencyRefs(text: string | null | undefined, owner: string): IssueRef[] {
  if (!text) return [];
  const found = new Map<string, IssueRef>();
  for (const line of text.split(/\r?\n/)) {
    const mark = MARK.exec(line);
    if (!mark) continue;
    const tail = line.slice(mark.index + mark[0].length, mark.index + mark[0].length + WINDOW);
    for (const match of tail.matchAll(REF)) {
      if ((match[1] ?? "").toLowerCase() !== owner.toLowerCase()) continue;
      const ref = { repository: `${match[1]}/${match[2]}`, number: Number(match[3]) };
      found.set(refKey(ref), ref);
    }
  }
  return [...found.values()];
}
