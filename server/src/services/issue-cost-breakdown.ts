import { equivalentCostCents } from "./equivalent-pricing.js";
import { isUuidLike, type CostByIssueId, type IssueCostAgentBreakdown, type IssueCostRunBreakdown } from "@paperclipai/shared";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { issues, type Db } from "@paperclipai/db";

// Issue cost breakdowns (per agent, per run) and the task-list batch lookup.
// Kept out of costs.ts, which re-exports the public helpers.

export interface RunUsageByModelRow {
  model: string | null;
  runs: number | string;
  inputTokens: number | string;
  cachedInputTokens: number | string;
  outputTokens: number | string;
}

/** API-equivalent estimate from run usage; display only, never a charge. */
export function summarizeEquivalentCost(rows: RunUsageByModelRow[]) {
  let cents = 0;
  let pricedRuns = 0;
  let unpricedRuns = 0;
  const unpricedModels = new Set<string>();
  const byModel: Array<{ model: string | null; runCount: number; equivalentCostCents: number | null }> = [];
  for (const row of rows) {
    const runCount = Number(row.runs) || 0;
    const price = equivalentCostCents({
      model: row.model,
      inputTokens: Number(row.inputTokens) || 0,
      cachedInputTokens: Number(row.cachedInputTokens) || 0,
      outputTokens: Number(row.outputTokens) || 0,
    });
    byModel.push({ model: row.model, runCount, equivalentCostCents: price.cents });
    if (price.cents === null) {
      unpricedRuns += runCount;
      unpricedModels.add(row.model ?? "unknown");
    } else {
      cents += price.cents;
      pricedRuns += runCount;
    }
  }
  return {
    equivalentCostCents: Math.round(cents * 100) / 100,
    equivalentPricedRunCount: pricedRuns,
    equivalentUnpricedRunCount: unpricedRuns,
    equivalentUnpricedModels: [...unpricedModels].sort(),
    equivalentByModel: byModel.sort((a, b) => (b.equivalentCostCents ?? 0) - (a.equivalentCostCents ?? 0)),
  };
}

/** Most recent runs returned in an issue tree's per-run breakdown. */
export const ISSUE_COST_RUN_BREAKDOWN_LIMIT = 50;

/** Most issues accepted by one batch cost lookup for the task list. */
export const COST_BY_ISSUE_IDS_LIMIT = 200;

/** Sum a non-negative integer counter stored as text in heartbeat_runs.usage_json. */
function usageCounterSum(runAlias: "hr" | "tr", key: "inputTokens" | "cachedInputTokens" | "outputTokens") {
  return sql.raw(`coalesce(sum(CASE WHEN ${runAlias}.usage_json ->> '${key}' ~ '^[0-9]+$' THEN (${runAlias}.usage_json ->> '${key}')::numeric END), 0)::text`);
}

function usageCounter(runAlias: "hr" | "tr", key: "inputTokens" | "cachedInputTokens" | "outputTokens") {
  return sql.raw(`coalesce(CASE WHEN ${runAlias}.usage_json ->> '${key}' ~ '^[0-9]+$' THEN (${runAlias}.usage_json ->> '${key}')::numeric END, 0)::text`);
}

interface AgentModelUsageRow extends RunUsageByModelRow {
  agentId: string;
  agentName: string | null;
  costCents: string | number | null;
}

interface RunBreakdownRow {
  runId: string;
  agentId: string;
  agentName: string | null;
  startedAt: Date | string | null;
  status: string;
  model: string | null;
  inputTokens: string | number;
  cachedInputTokens: string | number;
  outputTokens: string | number;
  costCents: string | number | null;
}

function roundCents(value: number) {
  return Math.round(value * 100) / 100;
}

/** Fold per-(agent, model) usage rows into one row per agent. */
export function summarizeAgentBreakdown(rows: AgentModelUsageRow[]): IssueCostAgentBreakdown[] {
  const byAgent = new Map<string, { entry: IssueCostAgentBreakdown; usage: RunUsageByModelRow[] }>();
  for (const row of rows) {
    let item = byAgent.get(row.agentId);
    if (!item) {
      item = {
        entry: {
          agentId: row.agentId, agentName: row.agentName, runCount: 0,
          inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0,
          costCents: 0, equivalentCostCents: 0, equivalentUnpricedRunCount: 0,
        },
        usage: [],
      };
      byAgent.set(row.agentId, item);
    }
    const { entry } = item;
    entry.runCount += Number(row.runs) || 0;
    entry.inputTokens += Number(row.inputTokens) || 0;
    entry.cachedInputTokens += Number(row.cachedInputTokens) || 0;
    entry.outputTokens += Number(row.outputTokens) || 0;
    entry.costCents += Number(row.costCents) || 0;
    item.usage.push(row);
  }
  return [...byAgent.values()].map(({ entry, usage }) => {
    const equivalent = summarizeEquivalentCost(usage);
    return {
      ...entry,
      tokens: entry.inputTokens + entry.cachedInputTokens + entry.outputTokens,
      costCents: roundCents(entry.costCents),
      equivalentCostCents: equivalent.equivalentCostCents,
      equivalentUnpricedRunCount: equivalent.equivalentUnpricedRunCount,
    };
  }).sort((a, b) => b.equivalentCostCents - a.equivalentCostCents || b.costCents - a.costCents || b.runCount - a.runCount);
}

export function toRunBreakdown(row: RunBreakdownRow): IssueCostRunBreakdown {
  const inputTokens = Number(row.inputTokens) || 0;
  const cachedInputTokens = Number(row.cachedInputTokens) || 0;
  const outputTokens = Number(row.outputTokens) || 0;
  const startedAt = row.startedAt == null ? null : new Date(row.startedAt);
  return {
    runId: row.runId,
    agentId: row.agentId,
    agentName: row.agentName,
    startedAt: startedAt && !Number.isNaN(startedAt.getTime()) ? startedAt.toISOString() : null,
    status: row.status,
    model: row.model,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    tokens: inputTokens + cachedInputTokens + outputTokens,
    costCents: roundCents(Number(row.costCents) || 0),
    equivalentCostCents: equivalentCostCents({ model: row.model, inputTokens, cachedInputTokens, outputTokens }).cents,
  };
}

// Same alias name as the caller's own tree queries in costs.ts.
const childIssues = alias(issues, "child");

// Runs linked to the tree (same link as runUsageSql), with each run's
// real ledger cost summed in a separate CTE so cost events never fan
// out the run rows. Feeds the per-agent and per-run breakdowns.
function treeRunsCte(companyId: string, cteSeedText: SQL) {
  return sql`
  WITH RECURSIVE issue_tree(id) AS (
    ${cteSeedText}
    UNION ALL
    SELECT (${childIssues.id})::text
    FROM ${issues} ${childIssues}
    JOIN issue_tree ON (${childIssues.parentId})::text = issue_tree.id
    WHERE ${childIssues.companyId} = ${companyId}
      AND ${childIssues.hiddenAt} IS NULL
      AND ${childIssues.harnessKind} IS NULL
  ),
  tree_runs AS (
    SELECT hr.id, hr.agent_id, hr.status, hr.started_at, hr.created_at, hr.usage_json
    FROM heartbeat_runs hr
    WHERE hr.company_id = ${companyId}
      AND hr.context_snapshot ->> 'issueId' IN (SELECT id FROM issue_tree)
  ),
  run_cost AS (
    SELECT ce.heartbeat_run_id AS run_id, sum(ce.cost_cents) AS cost_cents
    FROM cost_events ce
    WHERE ce.company_id = ${companyId}
      AND ce.heartbeat_run_id IN (SELECT id FROM tree_runs)
    GROUP BY 1
  )
`;
}

export function issueTreeAgentBreakdownSql(companyId: string, cteSeedText: SQL) {
  return sql`
    ${treeRunsCte(companyId, cteSeedText)}
    SELECT
      tr.agent_id::text AS "agentId",
      a.name AS "agentName",
      tr.usage_json ->> 'model' AS "model",
      count(*)::int AS "runs",
      ${usageCounterSum("tr", "inputTokens")} AS "inputTokens",
      ${usageCounterSum("tr", "cachedInputTokens")} AS "cachedInputTokens",
      ${usageCounterSum("tr", "outputTokens")} AS "outputTokens",
      coalesce(sum(rc.cost_cents), 0)::text AS "costCents"
    FROM tree_runs tr
    LEFT JOIN agents a ON a.id = tr.agent_id AND a.company_id = ${companyId}
    LEFT JOIN run_cost rc ON rc.run_id = tr.id
    GROUP BY 1, 2, 3
  `;
}

export function issueTreeRunBreakdownSql(companyId: string, cteSeedText: SQL) {
  return sql`
    ${treeRunsCte(companyId, cteSeedText)}
    SELECT
      tr.id::text AS "runId",
      tr.agent_id::text AS "agentId",
      a.name AS "agentName",
      coalesce(tr.started_at, tr.created_at) AS "startedAt",
      tr.status AS "status",
      tr.usage_json ->> 'model' AS "model",
      ${usageCounter("tr", "inputTokens")} AS "inputTokens",
      ${usageCounter("tr", "cachedInputTokens")} AS "cachedInputTokens",
      ${usageCounter("tr", "outputTokens")} AS "outputTokens",
      coalesce(rc.cost_cents, 0)::text AS "costCents"
    FROM tree_runs tr
    LEFT JOIN agents a ON a.id = tr.agent_id AND a.company_id = ${companyId}
    LEFT JOIN run_cost rc ON rc.run_id = tr.id
    ORDER BY coalesce(tr.started_at, tr.created_at) DESC, tr.id DESC
    LIMIT ${ISSUE_COST_RUN_BREAKDOWN_LIMIT}
  `;
}

/** Per-agent and per-run breakdowns from the two tree queries above. */
export function summarizeTreeBreakdown(agentResult: unknown, runResult: unknown) {
  const byAgent = summarizeAgentBreakdown((Array.isArray(agentResult) ? agentResult : []) as AgentModelUsageRow[]);
  const byRun = ((Array.isArray(runResult) ? runResult : []) as RunBreakdownRow[]).map(toRunBreakdown);
  return { byAgent, byRun, byRunTotalCount: byAgent.reduce((sum, agent) => sum + agent.runCount, 0) };
}

/** All-time cost totals for a page of tasks, in one pass over their runs
 * (plus one ledger query). Unknown, hidden or foreign issue ids are
 * omitted; callers treat a missing id as zero. Each task counts its own
 * runs only, not its sub-tasks. */
export async function costByIssueIds(db: Db, companyId: string, issueIds: string[]): Promise<CostByIssueId[]> {
  const ids = [...new Set(issueIds.filter((id) => isUuidLike(id)))].slice(0, COST_BY_ISSUE_IDS_LIMIT);
  if (ids.length === 0) return [];
  const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const [usageResult, ledgerResult] = await Promise.all([
    db.execute(sql`
      SELECT
        i.id::text AS "issueId",
        hr.usage_json ->> 'model' AS "model",
        count(*)::int AS "runs",
        ${usageCounterSum("hr", "inputTokens")} AS "inputTokens",
        ${usageCounterSum("hr", "cachedInputTokens")} AS "cachedInputTokens",
        ${usageCounterSum("hr", "outputTokens")} AS "outputTokens"
      FROM heartbeat_runs hr
      JOIN issues i ON i.id::text = hr.context_snapshot ->> 'issueId' AND i.company_id = ${companyId}
      WHERE hr.company_id = ${companyId}
        AND hr.context_snapshot ->> 'issueId' IN (${idList})
        AND i.hidden_at IS NULL
      GROUP BY 1, 2
    `),
    db.execute(sql`
      SELECT ce.issue_id::text AS "issueId", coalesce(sum(ce.cost_cents), 0)::text AS "costCents"
      FROM cost_events ce
      JOIN issues i ON i.id = ce.issue_id AND i.company_id = ${companyId}
      WHERE ce.company_id = ${companyId}
        AND ce.issue_id::text IN (${idList})
        AND i.hidden_at IS NULL
      GROUP BY 1
    `),
  ]);
  const usageRows = (Array.isArray(usageResult) ? usageResult : []) as Array<RunUsageByModelRow & { issueId: string }>;
  const ledgerRows = (Array.isArray(ledgerResult) ? ledgerResult : []) as Array<{ issueId: string; costCents: string | number }>;
  const byIssue = new Map<string, { entry: CostByIssueId; usage: RunUsageByModelRow[] }>();
  const entryFor = (issueId: string) => {
    let item = byIssue.get(issueId);
    if (!item) {
      item = {
        entry: {
          issueId, runCount: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
          costCents: 0, equivalentCostCents: 0, equivalentUnpricedRunCount: 0,
        },
        usage: [],
      };
      byIssue.set(issueId, item);
    }
    return item;
  };
  for (const row of usageRows) {
    const item = entryFor(row.issueId);
    item.entry.runCount += Number(row.runs) || 0;
    item.entry.inputTokens += Number(row.inputTokens) || 0;
    item.entry.cachedInputTokens += Number(row.cachedInputTokens) || 0;
    item.entry.outputTokens += Number(row.outputTokens) || 0;
    item.usage.push(row);
  }
  for (const row of ledgerRows) entryFor(row.issueId).entry.costCents = roundCents(Number(row.costCents) || 0);
  return [...byIssue.values()].map(({ entry, usage }) => {
    const equivalent = summarizeEquivalentCost(usage);
    return {
      ...entry,
      equivalentCostCents: equivalent.equivalentCostCents,
      equivalentUnpricedRunCount: equivalent.equivalentUnpricedRunCount,
    };
  });
}
