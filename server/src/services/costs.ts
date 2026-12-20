import { receiptFingerprint } from "./receipt-fingerprint.js";
import { equivalentCostCents } from "./equivalent-pricing.js";
import { agentAvatarUrl, resolveAgentAppearance, createCostEventSchema, createServiceCostEventSchema, normalizeCents, isUuidLike, type MoneyInput, type CostByUserReport, type CostByIssue, type CostByIssueId, type IssueCostAgentBreakdown, type IssueCostRunBreakdown } from "@paperclipai/shared";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, authUsers, companies, companyMemberships, costEvents, heartbeatRuns, issues, projects, goals, aiSubscriptions } from "@paperclipai/db";
import { notFound, unprocessable, conflict } from "../errors.js";
import type { BudgetServiceHooks } from "./budgets.js";
import { logActivity, type LogActivityInput, type ActivityPublication } from "./activity-log.js";
import { withAccountingReadSnapshot, withOperationAccountingTransaction } from "./accounting-transaction.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { visibleIssueCondition } from "./issue-visibility.js";

import { resolveCostDateRange, type CostDateRange } from "./cost-date-range.js";
import { inferableBillingSql } from "./billing-inference.js";
export type { CostDateRange } from "./cost-date-range.js";

const METERED_BILLING_TYPE = "metered_api";
const SUBSCRIPTION_BILLING_TYPES = ["subscription_included", "subscription_overage"] as const;

// Pre-receipt Codex events stored cache reads inside input; Pi/OpenCode used
// provider-qualified model IDs and already excluded cache reads. Normalize each
// historical row before aggregation so mixed old/new groups share the current
// exclusive-input contract. Preserve the original ledger and monetary amounts.
export const ordinaryInputTokens = sql<number>`case
  when ${costEvents.receiptHash} is null and ${costEvents.provider} = 'openai'
    and ${costEvents.model} not like 'openai/_%'
    then greatest(0, ${costEvents.inputTokens} - ${costEvents.cachedInputTokens})
  else ${costEvents.inputTokens} end`;

function sumAsNumber(column: typeof costEvents.costCents | typeof costEvents.inputTokens | typeof costEvents.cachedInputTokens | typeof costEvents.outputTokens | ReturnType<typeof sql>) {
  return sql<number>`coalesce(sum(${column}), 0)::double precision`;
}

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

export async function getMonthlySpendTotal(
  db: Db,
  scope: { companyId: string; agentId?: string | null },
) {
  const { start, end } = currentUtcMonthWindow();
  const conditions = [
    eq(costEvents.companyId, scope.companyId),
    gte(costEvents.occurredAt, start),
    lt(costEvents.occurredAt, end),
  ];
  if (scope.agentId) {
    conditions.push(eq(costEvents.agentId, scope.agentId));
  }
  const [row] = await db
    .select({
      total: sumAsNumber(costEvents.costCents),
    })
    .from(costEvents)
    .where(and(...conditions));
  return Number(row?.total ?? 0);
}

export async function createCostEventInTransaction(db: Db, companyId: string, data: Omit<typeof costEvents.$inferInsert, "companyId" | "receiptHash" | "costCents"> & { costCents: MoneyInput }, publications: ActivityPublication[] = [], actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">,
  options: { deferBudgetEvaluation?: boolean } = {}) {
  const parsed = ((data.usageKind === "decision" || data.usageKind === "fast_response" || data.usageKind === "prompt_injection" || data.usageKind === "responsibility_summary") ? createServiceCostEventSchema : createCostEventSchema).safeParse({ ...data, occurredAt: data.occurredAt.toISOString() });
  if (!parsed.success) throw unprocessable("Invalid cost receipt", parsed.error.flatten());
  const values = {
    ...parsed.data,
    issueId: parsed.data.issueId ?? null,
    projectId: parsed.data.projectId ?? null,
    goalId: parsed.data.goalId ?? null,
    heartbeatRunId: parsed.data.heartbeatRunId ?? null,
    billingCode: parsed.data.billingCode ?? null,
    idempotencyKey: parsed.data.idempotencyKey ?? null,
    costCents: normalizeCents(parsed.data.costCents),
    occurredAt: new Date(parsed.data.occurredAt),
  };
  const receiptHash = receiptFingerprint(values);
  // Older receipts hashed the numeric API value. Retain replay compatibility
  // only when the decimal value survives that representation exactly.
  let legacyHash: string | null = null;
  try {
    if (normalizeCents(Number(values.costCents)) === values.costCents) legacyHash = receiptFingerprint({ ...values, costCents: Number(values.costCents) });
  } catch { /* The legacy number may round beyond the decimal storage limit. */ }
  if (values.idempotencyKey) {
    const [existing] = await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.idempotencyKey, values.idempotencyKey),
    ));
    if (existing) {
      if (existing.receiptHash !== receiptHash && existing.receiptHash !== legacyHash) throw conflict("Idempotency key already used for a different cost receipt");
      const [exact] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text` }).from(costEvents).where(eq(costEvents.id, existing.id));
      return { ...existing, costCentsExact: normalizeCents(exact.costCents) };
    }
  }
  const links = [
    [agents, values.agentId, "Agent"], [issues, values.issueId, "Issue"],
    [projects, values.projectId, "Project"], [goals, values.goalId, "Goal"],
    [heartbeatRuns, values.heartbeatRunId, "Heartbeat run"],
  ] as const;
  for (const [table, id, label] of links) {
    if (!id) continue;
    const [row] = await db.select({ companyId: table.companyId }).from(table).where(eq(table.id, id));
    if (!row) throw notFound(`${label} not found`);
    if (row.companyId !== companyId) throw unprocessable(`${label} does not belong to company`);
  }
  let subscriptionId: string | null = null;
  if (values.heartbeatRunId) {
    const [run] = await db.select({ agentId: heartbeatRuns.agentId, context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, values.heartbeatRunId));
    if (run.agentId !== values.agentId) throw unprocessable("Heartbeat run does not belong to agent");
    const attribution = run.context?.aiConnection as { subscriptionId?: unknown; provider?: unknown } | undefined;
    if (SUBSCRIPTION_BILLING_TYPES.includes(values.billingType as typeof SUBSCRIPTION_BILLING_TYPES[number]) && attribution?.provider === values.provider && typeof attribution.subscriptionId === "string" && isUuidLike(attribution.subscriptionId)) {
      const [account] = await db.select({ id: aiSubscriptions.id }).from(aiSubscriptions).where(and(eq(aiSubscriptions.id, attribution.subscriptionId), eq(aiSubscriptions.companyId, companyId), eq(aiSubscriptions.provider, values.provider)));
      subscriptionId = account?.id ?? null;
    }
  }
  // Server-derived attribution stays outside the immutable receipt fingerprint;
  // replaying a receipt must not depend on later account metadata changes.
  const [inserted] = await db.insert(costEvents).values({ ...values, subscriptionId, costCents: sql`${values.costCents}::numeric`, reportedCostCents: values.costCents, id: data.id, companyId, receiptHash })
    .onConflictDoNothing().returning();
  if (!inserted) {
    const [winner] = values.idempotencyKey ? await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.idempotencyKey, values.idempotencyKey))) : [];
    if (!winner) throw Object.assign(new Error("Concurrent cost receipt requires a fresh snapshot"), { code: "40001" });
    if (winner.receiptHash !== receiptHash && winner.receiptHash !== legacyHash)
      throw conflict("Idempotency key already used for a different cost receipt");
    const [exact] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text` }).from(costEvents).where(eq(costEvents.id, winner.id));
    return { ...winner, costCentsExact: normalizeCents(exact.costCents) };
  }
  const event = inserted;
  if (!options.deferBudgetEvaluation) await queueBudgetEvaluation(db, { companyId, agentId: event.agentId, projectId: event.projectId });
  await logActivity(db, {
    companyId, actorType: actor?.actorType ?? "system", actorId: actor?.actorId ?? "cost_accounting", agentId: actor?.agentId ?? event.agentId,
    ...((event.usageKind === "decision" || event.usageKind === "fast_response" || event.usageKind === "prompt_injection" || event.usageKind === "responsibility_summary") ? { responsibleUserIdOverride: event.responsibleUserId } : {}),
    runId: event.heartbeatRunId, action: "cost.reported", entityType: "cost_event", entityId: event.id,
    details: { costCents: event.costCents, costCentsExact: values.costCents, model: event.model, costStatus: event.costStatus },
  }, publications);
  return { ...event, costCentsExact: values.costCents };
}


interface RunUsageByModelRow {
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

export function costService(db: Db, _budgetHooks: BudgetServiceHooks = {}) {
  return {
    createEvent: async (companyId: string, data: Omit<typeof costEvents.$inferInsert, "companyId" | "receiptHash" | "costCents"> & { costCents: MoneyInput }, actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">) => {
      if (data.idempotencyKey?.startsWith("heartbeat:")) throw unprocessable("The heartbeat idempotency namespace is reserved for run receipts");
      const event = await withOperationAccountingTransaction(db, companyId, (tx, publications) => createCostEventInTransaction(tx, companyId, data, publications, actor));
      return event;
    },

    summary: async (companyId: string, range?: CostDateRange) => withAccountingReadSnapshot(db, companyId, async (db) => {
      const company = await db
        .select()
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);

      if (!company) throw notFound("Company not found");

      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      // Historical unknown-billing receipts of a local CLI agent without an AI
      // connection read as inferred subscription usage; the ledger is not rewritten.
      const inferable = inferableBillingSql({ billingType: costEvents.billingType, provider: costEvents.provider,
        model: costEvents.model, adapterType: agents.adapterType });
      const [{ total, totalExact, eventCount, unpricedEventCount, estimatedEventCount, unknownBillingEventCount, inferredBillingEventCount, partialEventCount }] = await db
        .select({
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unknownBillingEventCount: sql<number>`count(*) filter (where ${costEvents.billingType} = 'unknown' and not ${inferable})::int`,
          inferredBillingEventCount: sql<number>`count(*) filter (where ${inferable})::int`,
          // Partial receipts settled from the last checkpoint; never counted as unpriced.
          partialEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'partial')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included' and not ${inferable})::int`,
          total: sumAsNumber(costEvents.costCents),
          totalExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
        })
        .from(costEvents)
        .leftJoin(agents, and(eq(agents.id, costEvents.agentId), eq(agents.companyId, costEvents.companyId)))
        .where(and(...conditions));

      const pendingConditions = [eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.costAccountingPending, true),
        inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "cancelled", "interrupted"])];
      if (range?.from) pendingConditions.push(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) >= ${range.from.toISOString()}::timestamptz`);
      if (range?.to) pendingConditions.push(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) <= ${range.to.toISOString()}::timestamptz`);
      const [pending] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(...pendingConditions));
      const pendingRunCount = pending?.count ?? 0;
      const spendCents = Number(total);
      const utilization =
        company.budgetMonthlyCents > 0
          ? (spendCents / company.budgetMonthlyCents) * 100
          : 0;

      return {
        companyId,
        eventCount,
        unpricedEventCount,
        unknownBillingEventCount,
        inferredBillingEventCount,
        partialEventCount,
        estimatedEventCount,
        pendingRunCount,
        pricingComplete: unpricedEventCount === 0 && pendingRunCount === 0,
        spendCents,
        spendCentsExact: normalizeCents(totalExact),
        budgetCents: company.budgetMonthlyCents,
        utilizationPercent: Number(utilization.toFixed(2)),
      };
    }),

    issueTreeSummary: async (
      companyId: string,
      issueId: string,
      options: { excludeRoot?: boolean } = {},
    ) => {
      // Callers must resolve and authorize a visible root issue before invoking this.
      // The route does that so zero counts are not mistaken for a missing root.
      const childIssues = alias(issues, "child");

      // The seed of the recursive CTE: when excludeRoot is true, start from
      // the direct children so the root issue itself is not counted.
      const cteSeed = options.excludeRoot
        ? sql`
            SELECT ${issues.id}
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.parentId} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `
        : sql`
            SELECT ${issues.id}
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `;

      const cteSeedText = options.excludeRoot
        ? sql`
            SELECT (${issues.id})::text AS id
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.parentId} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `
        : sql`
            SELECT (${issues.id})::text AS id
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `;

      const issueTreeCondition = sql<boolean>`
        ${issues.id} IN (
          WITH RECURSIVE issue_tree(id) AS (
            ${cteSeed}
            UNION ALL
            SELECT ${childIssues.id}
            FROM ${issues} ${childIssues}
            JOIN issue_tree ON ${childIssues.parentId} = issue_tree.id
            WHERE ${childIssues.companyId} = ${companyId}
              AND ${childIssues.hiddenAt} IS NULL
              AND ${childIssues.harnessKind} IS NULL
          )
          SELECT id FROM issue_tree
        )
      `;

      const runSummarySql = sql`
        WITH RECURSIVE issue_tree(id) AS (
          ${cteSeedText}
          UNION ALL
          SELECT (${childIssues.id})::text
          FROM ${issues} ${childIssues}
          JOIN issue_tree ON (${childIssues.parentId})::text = issue_tree.id
          WHERE ${childIssues.companyId} = ${companyId}
            AND ${childIssues.hiddenAt} IS NULL
            AND ${childIssues.harnessKind} IS NULL
        )
        SELECT
          count(distinct ${heartbeatRuns.id})::int AS "runCount",
          coalesce(sum(extract(epoch from (coalesce(${heartbeatRuns.finishedAt}, now()) - ${heartbeatRuns.startedAt})) * 1000), 0)::double precision AS "runtimeMs"
        FROM ${heartbeatRuns}
        WHERE ${heartbeatRuns.companyId} = ${companyId}
          AND ${heartbeatRuns.startedAt} IS NOT NULL
          AND (
            ${heartbeatRuns.contextSnapshot} ->> 'issueId' IN (SELECT id FROM issue_tree)
            OR EXISTS (
              SELECT 1
              FROM ${activityLog}
              JOIN issue_tree ON ${activityLog.entityId} = issue_tree.id
              WHERE ${activityLog.companyId} = ${companyId}
                AND ${activityLog.entityType} = 'issue'
                AND ${activityLog.runId} = ${heartbeatRuns.id}
            )
          )
      `;

      // Usage recorded on each run, grouped by model, for the API-equivalent
      // estimate. Subscription runs record $0 in the ledger, and many runs
      // never produce a cost event, so the runs themselves are the source.
      const runUsageSql = sql`
        WITH RECURSIVE issue_tree(id) AS (
          ${cteSeedText}
          UNION ALL
          SELECT (${childIssues.id})::text
          FROM ${issues} ${childIssues}
          JOIN issue_tree ON (${childIssues.parentId})::text = issue_tree.id
          WHERE ${childIssues.companyId} = ${companyId}
            AND ${childIssues.hiddenAt} IS NULL
            AND ${childIssues.harnessKind} IS NULL
        )
        SELECT
          ${heartbeatRuns.usageJson} ->> 'model' AS "model",
          count(*)::int AS "runs",
          coalesce(sum(CASE WHEN ${heartbeatRuns.usageJson} ->> 'inputTokens' ~ '^[0-9]+$' THEN (${heartbeatRuns.usageJson} ->> 'inputTokens')::numeric END), 0)::text AS "inputTokens",
          coalesce(sum(CASE WHEN ${heartbeatRuns.usageJson} ->> 'cachedInputTokens' ~ '^[0-9]+$' THEN (${heartbeatRuns.usageJson} ->> 'cachedInputTokens')::numeric END), 0)::text AS "cachedInputTokens",
          coalesce(sum(CASE WHEN ${heartbeatRuns.usageJson} ->> 'outputTokens' ~ '^[0-9]+$' THEN (${heartbeatRuns.usageJson} ->> 'outputTokens')::numeric END), 0)::text AS "outputTokens"
        FROM ${heartbeatRuns}
        WHERE ${heartbeatRuns.companyId} = ${companyId}
          AND ${heartbeatRuns.usageJson} IS NOT NULL
          AND ${heartbeatRuns.contextSnapshot} ->> 'issueId' IN (SELECT id FROM issue_tree)
        GROUP BY 1
      `;

      // Runs linked to the tree (same link as runUsageSql), with each run's
      // real ledger cost summed in a separate CTE so cost events never fan
      // out the run rows. Feeds the per-agent and per-run breakdowns.
      const treeRunsCte = sql`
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
      const agentBreakdownSql = sql`
        ${treeRunsCte}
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
      const runBreakdownSql = sql`
        ${treeRunsCte}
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

      // Run cost-event aggregation and run-duration aggregation in parallel.
      // They're separate queries because cost_events fan out per-event and
      // joining heartbeat_runs through them would double-count run durations.
      const [costRowResult, runRowResult, runUsageResult, agentBreakdownResult, runBreakdownResult] = await Promise.all([
        db
          .select({
            issueCount: sql<number>`count(distinct ${issues.id})::int`,
            costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
            inputTokens: sumAsNumber(ordinaryInputTokens),
            cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
            outputTokens: sumAsNumber(costEvents.outputTokens),
          })
          .from(issues)
          .leftJoin(
            costEvents,
            and(
              eq(costEvents.companyId, companyId),
              eq(costEvents.issueId, issues.id),
            ),
          )
          .where(
            and(
              eq(issues.companyId, companyId),
              visibleIssueCondition(),
              issueTreeCondition,
            ),
          ),
        db.execute(runSummarySql),
        db.execute(runUsageSql),
        db.execute(agentBreakdownSql),
        db.execute(runBreakdownSql),
      ]);

      const byAgent = summarizeAgentBreakdown(
        (Array.isArray(agentBreakdownResult) ? agentBreakdownResult : []) as AgentModelUsageRow[],
      );
      const byRun = ((Array.isArray(runBreakdownResult) ? runBreakdownResult : []) as RunBreakdownRow[]).map(toRunBreakdown);

      const equivalent = summarizeEquivalentCost(
        (Array.isArray(runUsageResult) ? runUsageResult : []) as RunUsageByModelRow[],
      );

      const costRow = costRowResult[0];
      const runRow = Array.isArray(runRowResult)
        ? (runRowResult[0] as { runCount?: number | string | null; runtimeMs?: number | string | null } | undefined)
        : undefined;

      return {
        issueId,
        issueCount: Number(costRow?.issueCount ?? 0),
        includeDescendants: true,
        costCents: Number(costRow?.costCents ?? 0),
        costCentsExact: normalizeCents(costRow?.costCentsExact ?? 0),
        inputTokens: Number(costRow?.inputTokens ?? 0),
        cachedInputTokens: Number(costRow?.cachedInputTokens ?? 0),
        outputTokens: Number(costRow?.outputTokens ?? 0),
        runCount: Number(runRow?.runCount ?? 0),
        runtimeMs: Number(runRow?.runtimeMs ?? 0),
        ...equivalent,
        byAgent,
        byRun,
        byRunTotalCount: byAgent.reduce((sum, agent) => sum + agent.runCount, 0),
      };
    },

    byUser: (companyId: string, range?: CostDateRange): Promise<CostByUserReport> => withAccountingReadSnapshot(db, companyId, async tx => {
      // Keep membership, identity and spend in one non-blocking read snapshot.
      const members = await tx.select({
        userId: companyMemberships.principalId,
        status: companyMemberships.status,
        userName: authUsers.name,
        userImage: authUsers.image,
      }).from(companyMemberships)
        .leftJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
        .where(and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          ne(companyMemberships.principalId, "local-board"),
        ));
      const activeMembers = members.filter(member => member.status === "active");
      const activeUserCount = activeMembers.length;

      const bounds = resolveCostDateRange(range);
      const conditions = [eq(costEvents.companyId, companyId)];
      if (bounds.from) conditions.push(gte(costEvents.occurredAt, bounds.from));
      if (bounds.to) conditions.push(lte(costEvents.occurredAt, bounds.to));
      const totals = await tx.select({
        userId: companyMemberships.principalId,
        eventCount: sql<number>`count(*)::int`,
        estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
        unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
        costCents: sumAsNumber(costEvents.costCents),
        costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
        inputTokens: sumAsNumber(ordinaryInputTokens),
        cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
        outputTokens: sumAsNumber(costEvents.outputTokens),
        runCount: sql<number>`count(distinct ${heartbeatRuns.id})::int`,
      }).from(costEvents)
        .leftJoin(heartbeatRuns, and(
          eq(heartbeatRuns.id, costEvents.heartbeatRunId),
          eq(heartbeatRuns.companyId, costEvents.companyId),
          eq(heartbeatRuns.agentId, costEvents.agentId),
        ))
        // Never resolve names through a foreign-company run or membership. Retain
        // former members' historical spend; missing attribution remains in the total.
        // The synthetic Board principal is not a person. Any historical charges
        // attached to it remain in Unattributed so the report still reconciles.
        .leftJoin(companyMemberships, and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          ne(companyMemberships.principalId, "local-board"),
          eq(companyMemberships.principalId, sql`case when ${costEvents.usageKind} in ('decision', 'fast_response', 'prompt_injection') then ${costEvents.responsibleUserId} else ${heartbeatRuns.responsibleUserId} end`),
        ))
        .where(and(...conditions))
        .groupBy(companyMemberships.principalId)
        .orderBy(desc(sql`sum(${costEvents.costCents})`), companyMemberships.principalId);
      const directory = new Map(members.map(member => [member.userId, member]));
      const rows: CostByUserReport["rows"] = totals.map(row => ({
        ...row,
        userName: row.userId ? directory.get(row.userId)?.userName ?? "Former user" : null,
        userImage: row.userId ? directory.get(row.userId)?.userImage ?? null : null,
        costCentsExact: normalizeCents(row.costCentsExact),
      }));
      const represented = new Set(rows.map(row => row.userId));
      for (const member of activeMembers.sort((a, b) => (a.userName ?? a.userId).localeCompare(b.userName ?? b.userId))) {
        if (represented.has(member.userId)) continue;
        rows.push({
          userId: member.userId, userName: member.userName ?? "Unknown user", userImage: member.userImage,
          eventCount: 0, estimatedEventCount: 0, unpricedEventCount: 0,
          costCents: 0, costCentsExact: "0.0000000",
          inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0,
        });
      }
      return { activeUserCount, rows };
    }),

    byAgent: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const rows = await db
        .select({
          agentId: costEvents.agentId,
          agentName: agents.name,
          agentAppearance: agents.appearance,
          agentStatus: agents.status,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
        })
        .from(costEvents)
        .leftJoin(agents, eq(costEvents.agentId, agents.id))
        .where(and(...conditions))
        .groupBy(costEvents.agentId, agents.name, agents.appearance, agents.status)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
      return rows.map(row => {
        const appearance = row.agentId ? resolveAgentAppearance(row.agentAppearance, row.agentId) : null;
        return { ...row, agentAppearance: appearance, avatarUrl: appearance ? agentAvatarUrl(appearance, 512) : undefined };
      });
    },

    byProvider: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      return db
        .select({
          provider: costEvents.provider,
          biller: costEvents.biller,
          billingType: costEvents.billingType,
          model: costEvents.model,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.provider, costEvents.biller, costEvents.billingType, costEvents.model)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
    },

    byBiller: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      return db
        .select({
          biller: costEvents.biller,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
          providerCount: sql<number>`count(distinct ${costEvents.provider})::int`,
          modelCount: sql<number>`count(distinct ${costEvents.model})::int`,
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.biller)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
    },

    /**
     * aggregates cost_events by provider for each of three rolling windows:
     * last 5 hours, last 24 hours, last 7 days.
     * purely internal consumption data, no external rate-limit sources.
     */
    windowSpend: async (companyId: string) => {
      const windows = [
        { label: "5h", hours: 5 },
        { label: "24h", hours: 24 },
        { label: "7d", hours: 168 },
      ] as const;

      const now = new Date();
      const results = await Promise.all(
        windows.map(async ({ label, hours }) => {
          const since = new Date(now.getTime() - hours * 60 * 60 * 1000);
          const rows = await db
            .select({
              provider: costEvents.provider,
              biller: sql<string>`case when count(distinct ${costEvents.biller}) = 1 then min(${costEvents.biller}) else 'mixed' end`,
              costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
              inputTokens: sumAsNumber(ordinaryInputTokens),
              cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
              outputTokens: sumAsNumber(costEvents.outputTokens),
            })
            .from(costEvents)
            .where(
              and(
                eq(costEvents.companyId, companyId),
                gte(costEvents.occurredAt, since),
                lte(costEvents.occurredAt, now),
              ),
            )
            .groupBy(costEvents.provider)
            .orderBy(desc(sumAsNumber(costEvents.costCents)));

          return rows.map((row) => ({
            provider: row.provider,
            biller: row.biller,
            window: label as string,
            windowHours: hours,
            costCents: row.costCents,
            costCentsExact: normalizeCents(row.costCentsExact),
            inputTokens: row.inputTokens,
            cachedInputTokens: row.cachedInputTokens,
            outputTokens: row.outputTokens,
          }));
        }),
      );

      return results.flat();
    },

    byAgentModel: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      // single query: group by agent + provider + model.
      // the (companyId, agentId, occurredAt) composite index covers this well.
      // order by provider + model for stable db-level ordering; cost-desc sort
      // within each agent's sub-rows is done client-side in the ui memo.
      const rows = await db
        .select({
          agentId: costEvents.agentId,
          agentName: agents.name,
          agentAppearance: agents.appearance,
          provider: costEvents.provider,
          biller: costEvents.biller,
          billingType: costEvents.billingType,
          model: costEvents.model,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
        })
        .from(costEvents)
        .leftJoin(agents, eq(costEvents.agentId, agents.id))
        .where(and(...conditions))
        .groupBy(
          costEvents.agentId,
          agents.name,
          agents.appearance,
          costEvents.provider,
          costEvents.biller,
          costEvents.billingType,
          costEvents.model,
        )
        .orderBy(costEvents.provider, costEvents.biller, costEvents.billingType, costEvents.model);
      return rows.map(row => {
        const appearance = row.agentId ? resolveAgentAppearance(row.agentAppearance, row.agentId) : null;
        return { ...row, agentAppearance: appearance, avatarUrl: appearance ? agentAvatarUrl(appearance, 512) : undefined };
      });
    },

    /** Cost per task: run usage grouped by issue, priced at the API-equivalent
     * rate card (display only), plus the real recorded cost of those runs. */
    byIssue: async (companyId: string, range?: CostDateRange): Promise<CostByIssue[]> => {
      range = resolveCostDateRange(range);
      const fromCond = range?.from ? sql`AND hr.created_at >= ${range.from}` : sql``;
      const toCond = range?.to ? sql`AND hr.created_at <= ${range.to}` : sql``;
      const num = (key: string) => sql.raw(`coalesce(sum(CASE WHEN hr.usage_json ->> '${key}' ~ '^[0-9]+$' THEN (hr.usage_json ->> '${key}')::numeric END), 0)::text`);
      const result = await db.execute(sql`
        SELECT
          i.id::text AS "issueId",
          i.identifier AS "identifier",
          i.title AS "title",
          i.status AS "status",
          hr.usage_json ->> 'model' AS "model",
          count(*)::int AS "runs",
          ${num("inputTokens")} AS "inputTokens",
          ${num("cachedInputTokens")} AS "cachedInputTokens",
          ${num("outputTokens")} AS "outputTokens",
          coalesce(sum(CASE WHEN hr.usage_json ->> 'costUsd' ~ '^[0-9.]+$' THEN (hr.usage_json ->> 'costUsd')::numeric END), 0)::text AS "costUsd"
        FROM heartbeat_runs hr
        JOIN issues i ON i.id::text = hr.context_snapshot ->> 'issueId' AND i.company_id = ${companyId}
        WHERE hr.company_id = ${companyId}
          AND hr.usage_json IS NOT NULL
          AND i.hidden_at IS NULL
          ${fromCond}
          ${toCond}
        GROUP BY 1, 2, 3, 4, 5
      `);
      const rows = (Array.isArray(result) ? result : []) as Array<RunUsageByModelRow & {
        issueId: string; identifier: string | null; title: string; status: string; costUsd: string;
      }>;
      const byIssue = new Map<string, CostByIssue & { _rows: RunUsageByModelRow[] }>();
      for (const row of rows) {
        let entry = byIssue.get(row.issueId);
        if (!entry) {
          entry = {
            issueId: row.issueId, identifier: row.identifier, title: row.title, status: row.status,
            runCount: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costCents: 0,
            equivalentCostCents: 0, equivalentUnpricedRunCount: 0, _rows: [],
          };
          byIssue.set(row.issueId, entry);
        }
        entry.runCount += Number(row.runs) || 0;
        entry.inputTokens += Number(row.inputTokens) || 0;
        entry.cachedInputTokens += Number(row.cachedInputTokens) || 0;
        entry.outputTokens += Number(row.outputTokens) || 0;
        entry.costCents += Math.round((Number(row.costUsd) || 0) * 10_000) / 100;
        entry._rows.push(row);
      }
      return [...byIssue.values()].map(({ _rows, ...entry }) => {
        const equivalent = summarizeEquivalentCost(_rows);
        return {
          ...entry,
          costCents: Math.round(entry.costCents * 100) / 100,
          equivalentCostCents: equivalent.equivalentCostCents,
          equivalentUnpricedRunCount: equivalent.equivalentUnpricedRunCount,
        };
      }).sort((a, b) => b.equivalentCostCents - a.equivalentCostCents || b.runCount - a.runCount);
    },

    /** All-time cost totals for a page of tasks, in one pass over their runs
     * (plus one ledger query). Unknown, hidden or foreign issue ids are
     * omitted; callers treat a missing id as zero. Each task counts its own
     * runs only, not its sub-tasks. */
    byIssueIds: async (companyId: string, issueIds: string[]): Promise<CostByIssueId[]> => {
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
    },

    byProject: async (companyId: string, range?: CostDateRange) => {
      const issueIdAsText = sql<string>`${issues.id}::text`;
      const runProjectLinks = db
        .select({
          runId: activityLog.runId,
          projectId: sql<string>`min(${issues.projectId}::text)::uuid`.as("linked_project_id"),
        })
        .from(activityLog)
        .innerJoin(
          issues,
          and(
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issueIdAsText),
          ),
        )
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(issues.companyId, companyId),
            isNotNull(activityLog.runId),
            isNotNull(issues.projectId),
          ),
        )
        .groupBy(activityLog.runId)
        .having(sql`count(distinct ${issues.projectId}) = 1`)
        .as("run_project_links");

      const effectiveProjectId = sql<string | null>`coalesce(${costEvents.projectId}, case when ${costEvents.receiptHash} is null then ${runProjectLinks.projectId} end)`;
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const costCentsExpr = sumAsNumber(costEvents.costCents);

      return db
        .select({
          projectId: projects.id,
          projectName: projects.name,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          costCents: costCentsExpr,
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
        })
        .from(costEvents)
        .leftJoin(runProjectLinks, eq(costEvents.heartbeatRunId, runProjectLinks.runId))
        .leftJoin(projects, and(eq(projects.companyId, companyId), sql`${projects.id} = ${effectiveProjectId}`))
        .where(and(...conditions))
        .groupBy(projects.id, projects.name)
        .orderBy(desc(costCentsExpr));
    },
  };
}
