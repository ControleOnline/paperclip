import { GitHubError, type GitHubClient } from "./github-client.js";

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

/** Number of items in these columns of a Projects v2 board. */
export async function projectItemCount(client: GraphQL, project: ProjectRef, columns: string[]): Promise<number> {
  const root = project.ownerType === "user" ? "user" : "organization";
  const data = await client.graphql<Record<string, { projectV2?: { items?: { totalCount?: number } } | null } | null>>(
    `query($login: String!, $number: Int!, $query: String!) { ${root}(login: $login) { projectV2(number: $number) { items(first: 1, query: $query) { totalCount } } } }`,
    { login: project.owner, number: project.number, query: statusFilter(project.statusField, columns) },
  );
  const count = data[root]?.projectV2?.items?.totalCount;
  if (typeof count !== "number") throw new GitHubError("provider_payload", `GitHub project ${project.owner}#${project.number} returned no item count`);
  return count;
}

type ParentContent = { id?: string; number?: number; state?: string; repository?: { nameWithOwner?: string } };
type IssueContent = { __typename?: string; id?: string; number?: number; state?: string; title?: string; createdAt?: string; repository?: { nameWithOwner?: string }; labels?: { nodes?: Array<{ name?: string }> }; author?: { __typename?: string; login?: string } | null; parent?: ParentContent | null };
type ItemsPage = { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ id: string; fieldValueByName?: { name?: string } | null; content?: IssueContent | null }> };

/** Open issue cards in these columns of a Projects v2 board. */
export async function projectIssues(client: GraphQL, project: ProjectRef, columns: string[], limit = 5000): Promise<ProjectIssueItem[]> {
  const root = project.ownerType === "user" ? "user" : "organization";
  const out: ProjectIssueItem[] = [];
  let after: string | null = null;
  do {
    const data: Record<string, { projectV2?: { items?: ItemsPage } | null } | null> = await client.graphql(
      `query($login: String!, $number: Int!, $query: String!, $field: String!, $after: String) { ${root}(login: $login) { projectV2(number: $number) { items(first: 100, after: $after, query: $query) { pageInfo { hasNextPage endCursor } nodes { id fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } } content { __typename ... on Issue { id number state title createdAt repository { nameWithOwner } labels(first: 50) { nodes { name } } author { __typename login } parent { id number state repository { nameWithOwner } } } } } } } } }`,
      { login: project.owner, number: project.number, query: `is:issue is:open ${statusFilter(project.statusField, columns)}`, field: project.statusField, after },
    );
    const page: ItemsPage | undefined = data[root]?.projectV2?.items;
    for (const node of page?.nodes ?? []) {
      const c = node.content;
      if (c?.__typename !== "Issue" || !c.id || !c.number || !c.repository?.nameWithOwner) continue;
      out.push({
        itemId: node.id,
        column: node.fieldValueByName?.name ?? null,
        nodeId: c.id,
        number: c.number,
        repository: c.repository.nameWithOwner,
        state: (c.state ?? "").toLowerCase(),
        title: c.title ?? "",
        createdAt: c.createdAt ?? "",
        labels: (c.labels?.nodes ?? []).map((l) => l.name ?? "").filter(Boolean),
        author: c.author?.login ? { login: c.author.login, isBot: c.author.__typename === "Bot" } : null,
        parent: c.parent?.id && c.parent.number && c.parent.repository?.nameWithOwner
          ? { nodeId: c.parent.id, number: c.parent.number, repository: c.parent.repository.nameWithOwner, state: (c.parent.state ?? "").toLowerCase() }
          : null,
      });
    }
    after = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor ?? null : null;
  } while (after && out.length < limit);
  return out.slice(0, limit);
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
