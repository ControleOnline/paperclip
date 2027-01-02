import type { GitHubClient } from "./github-client.js";

/**
 * ControleOnline fork (#262): Projects v2 and sub-issue reads used by the
 * backlog package promotion. Kept out of github-client.ts so the client stays
 * a transport; these only need its public graphql call.
 */
type GraphQL = Pick<GitHubClient, "graphql">;

/** An issue card of a Projects v2 board. */
export interface ProjectIssueItem {
  itemId: string;
  column: string | null;
  nodeId: string;
  number: number;
  repository: string;
  state: string;
  title: string;
  createdAt: string;
  labels: string[];
  /** paperclip#385: who opened the issue; isBot = a GitHub App/bot account. */
  author?: { login: string; isBot: boolean } | null;
  /** paperclip#385: the sub-issue parent, when there is one. */
  parent?: FamilyIssue | null;
}

/** A member of a sub-issue tree. */
export interface FamilyIssue {
  nodeId: string;
  number: number;
  repository: string;
  state: string;
}

export interface ProjectRef {
  owner: string;
  ownerType: "organization" | "user";
  number: number;
  statusField: string;
}

/** Hard cap of the sub-issue tree walk; GitHub allows 100 sub-issues per parent and 8 levels. */
export const MAX_FAMILY_SIZE = 5000;

/** Projects v2 item filter for these status names. */
export function statusFilter(statusField: string, columns: string[]): string {
  const field = /^[A-Za-z0-9_-]+$/.test(statusField) ? statusField.toLowerCase() : `"${statusField.replace(/"/g, "")}"`;
  return `${field}:${columns.map((c) => `"${c.replace(/"/g, "")}"`).join(",")}`;
}

/** paperclip#435: the board is read over REST; GraphQL stays for the sub-issue walk and column moves. */
type BoardReader = Pick<GitHubClient, "projectBoardItems">;

function columnSet(columns: string[]): Set<string> {
  return new Set(columns.map((c) => c.trim().toLowerCase()));
}

/** Number of items in these columns of a Projects v2 board (any item type or state, as the board counts them). */
export async function projectItemCount(client: BoardReader, project: ProjectRef, columns: string[]): Promise<number> {
  const wanted = columnSet(columns);
  return (await client.projectBoardItems(project)).filter((item) => wanted.has((item.column ?? "").trim().toLowerCase())).length;
}

/** Open issue cards in these columns of a Projects v2 board, in board order. */
export async function projectIssues(client: BoardReader, project: ProjectRef, columns: string[], limit = 5000): Promise<ProjectIssueItem[]> {
  const wanted = columnSet(columns);
  const out: ProjectIssueItem[] = [];
  for (const item of await client.projectBoardItems(project)) {
    if (out.length >= limit) break;
    if (!item.isIssue || !item.nodeId || !item.number || !item.repository || item.state !== "open") continue;
    if (!wanted.has((item.column ?? "").trim().toLowerCase())) continue;
    out.push({
      itemId: item.itemId,
      column: item.column,
      nodeId: item.nodeId,
      number: item.number,
      repository: item.repository,
      state: item.state,
      title: item.title,
      createdAt: item.createdAt,
      labels: item.labels,
      author: item.author,
      parent: item.parent,
    });
  }
  return out;
}

/** Topmost parent of an issue (itself when it has none). Stops on a cycle. */
async function rootIssue(client: GraphQL, nodeId: string): Promise<string> {
  let root = nodeId;
  const climbed = new Set<string>([root]);
  for (;;) {
    const data = await client.graphql<{ node?: { id?: string; parent?: { id?: string } | null } | null }>(
      "query($id: ID!) { node(id: $id) { ... on Issue { id parent { id } } } }",
      { id: root },
    );
    const parent = data.node?.parent?.id;
    if (!parent || climbed.has(parent)) return root;
    climbed.add(parent);
    root = parent;
  }
}

type SubIssueNode = { id?: string; number?: number; state?: string; repository?: { nameWithOwner?: string }; subIssues?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ id?: string }> } };

/**
 * The whole sub-issue tree an issue belongs to: climbs to the topmost parent,
 * then walks every sub-issue below it. The root comes first. An issue with
 * neither parent nor sub-issues is a tree of one.
 */
export async function issueFamily(client: GraphQL, nodeId: string): Promise<FamilyIssue[]> {
  const out: FamilyIssue[] = [];
  const seen = new Set<string>();
  const queue = [await rootIssue(client, nodeId)];
  while (queue.length > 0 && out.length < MAX_FAMILY_SIZE) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    let after: string | null = null;
    let first = true;
    do {
      const data: { node?: SubIssueNode | null } = await client.graphql(
        "query($id: ID!, $after: String) { node(id: $id) { ... on Issue { id number state repository { nameWithOwner } subIssues(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } } } }",
        { id, after },
      );
      const node = data.node;
      if (!node?.id) break;
      if (first && node.number && node.repository?.nameWithOwner) {
        out.push({ nodeId: node.id, number: node.number, repository: node.repository.nameWithOwner, state: (node.state ?? "").toLowerCase() });
      }
      first = false;
      for (const child of node.subIssues?.nodes ?? []) if (child.id && !seen.has(child.id)) queue.push(child.id);
      after = node.subIssues?.pageInfo?.hasNextPage ? node.subIssues.pageInfo.endCursor ?? null : null;
    } while (after);
  }
  return out;
}
