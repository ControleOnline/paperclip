import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  createDb,
  companies,
  agents,
  activityLog,
  costEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { costService } from "../services/costs.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

const mockCostService = vi.hoisted(() => ({
  byIssueIds: vi.fn(),
}));
const mockAccessService = vi.hoisted(() => ({ decide: vi.fn() }));

function registerModuleMocks() {
  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    budgetService: () => ({}),
    costService: () => mockCostService,
    financeService: () => ({}),
    companyService: () => ({}),
    agentService: () => ({}),
    issueService: () => ({}),
    heartbeatService: () => ({ cancelBudgetScopeWork: vi.fn() }),
    logActivity: vi.fn(),
  }));
  vi.doMock("../services/quota-windows.js", () => ({ fetchAllQuotaWindows: vi.fn() }));
}

describe("batch task cost route", () => {
  const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
    const [costsRouteModule, middlewareModule] = await Promise.all([
      vi.importActual<typeof import("../routes/costs.js")>("../routes/costs.js"),
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    ]);
    return { ...costsRouteModule, errorHandler: middlewareModule.errorHandler };
  });

  function createApp(actor: any = { type: "board", userId: "board-user", source: "local_implicit" }) {
    const { costRoutes, errorHandler } = routeModules.value;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", costRoutes({} as any));
    app.use(errorHandler);
    return app;
  }

  const idA = "11111111-1111-4111-8111-111111111111";
  const idB = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({ allowed: true, action: "company_scope:read", reason: "allow_test", explanation: "Allowed." });
    mockCostService.byIssueIds.mockResolvedValue([{ issueId: idA, runCount: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 0, costCents: 0, equivalentCostCents: 1, equivalentUnpricedRunCount: 0 }]);
  });

  it("parses, de-duplicates and bounds the id list", () => {
    const { parseCostIssueIds } = routeModules.value;
    expect(parseCostIssueIds({})).toEqual([]);
    expect(parseCostIssueIds({ ids: `${idA}, ${idB},${idA}` })).toEqual([idA, idB]);
    expect(parseCostIssueIds({ ids: [idA, idB] })).toEqual([idA, idB]);
    expect(() => parseCostIssueIds({ ids: "not-a-uuid" })).toThrow(/invalid 'ids'/);
    expect(() => parseCostIssueIds({ ids: { a: idA } })).toThrow(/invalid 'ids'/);
    const tooMany = Array.from({ length: 201 }, () => randomUUID()).join(",");
    expect(() => parseCostIssueIds({ ids: tooMany })).toThrow(/at most 200/);
  });

  it("returns batch totals in one service call", async () => {
    const res = await request(createApp()).get(`/api/companies/company-1/costs/by-issue-ids?ids=${idA},${idB}`);
    expect(res.status).toBe(200);
    expect(mockCostService.byIssueIds).toHaveBeenCalledTimes(1);
    expect(mockCostService.byIssueIds).toHaveBeenCalledWith("company-1", [idA, idB]);
    expect(res.body).toHaveLength(1);
  });

  it("returns an empty list without querying when no ids are given", async () => {
    const res = await request(createApp()).get("/api/companies/company-1/costs/by-issue-ids");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockCostService.byIssueIds).not.toHaveBeenCalled();
  });

  it("rejects invalid ids", async () => {
    const res = await request(createApp()).get("/api/companies/company-1/costs/by-issue-ids?ids=nope");
    expect(res.status).toBe(400);
    expect(mockCostService.byIssueIds).not.toHaveBeenCalled();
  });

  it("applies the company cost-read authorization boundary", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: false, action: "company_scope:read", reason: "deny_test", explanation: "Denied." });
    const res = await request(createApp()).get(`/api/companies/company-1/costs/by-issue-ids?ids=${idA}`);
    expect(res.status).toBe(403);
    expect(mockCostService.byIssueIds).not.toHaveBeenCalled();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issue cost breakdowns", () => {
  let db!: ReturnType<typeof createDb>;
  let costs!: ReturnType<typeof costService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-breakdown-");
    db = createDb(tempDb.connectionString);
    costs = costService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const alphaId = randomUUID();
    const betaId = randomUUID();
    const rootId = randomUUID();
    const childId = randomUUID();
    const otherId = randomUUID();
    const hiddenId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([alphaId, betaId].map((id, index) => ({
      id,
      companyId,
      name: index === 0 ? "Alpha" : "Beta",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    })));
    await db.insert(issues).values([
      { id: rootId, companyId, title: "Root", status: "in_progress", priority: "medium", issueNumber: 1, identifier: "BRK-1" },
      { id: childId, companyId, parentId: rootId, title: "Child", status: "done", priority: "medium", issueNumber: 2, identifier: "BRK-2" },
      { id: otherId, companyId, title: "Other", status: "done", priority: "medium", issueNumber: 3, identifier: "BRK-3" },
      { id: hiddenId, companyId, title: "Hidden", status: "done", priority: "medium", issueNumber: 4, identifier: "BRK-4", hiddenAt: new Date("2026-04-01T00:00:00.000Z") },
    ]);
    const run = (id: string, agentId: string, issueId: string, startedAt: string, usageJson: Record<string, unknown> | null) => ({
      id,
      companyId,
      agentId,
      invocationSource: "on_demand",
      status: "succeeded",
      startedAt: new Date(startedAt),
      finishedAt: new Date(new Date(startedAt).getTime() + 60_000),
      contextSnapshot: { issueId },
      usageJson,
    });
    const r1 = randomUUID(), r2 = randomUUID(), r3 = randomUUID(), r4 = randomUUID(), r5 = randomUUID(), r6 = randomUUID();
    await db.insert(heartbeatRuns).values([
      // haiku: 1M input = $1.00 API-equivalent
      run(r1, alphaId, rootId, "2026-04-10T10:00:00.000Z", { model: "claude-haiku-4-5", inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }),
      // haiku: 200k output = $1.00 API-equivalent
      run(r2, betaId, childId, "2026-04-10T11:00:00.000Z", { model: "claude-haiku-4-5", inputTokens: 0, cachedInputTokens: 0, outputTokens: 200_000 }),
      // no rate card: unpriced
      run(r3, alphaId, childId, "2026-04-10T12:00:00.000Z", { model: "mystery", inputTokens: 10, cachedInputTokens: 0, outputTokens: 0 }),
      // outside the root's tree
      run(r4, betaId, otherId, "2026-04-10T13:00:00.000Z", { model: "claude-haiku-4-5", inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }),
      // no recorded usage
      run(r5, alphaId, rootId, "2026-04-10T09:00:00.000Z", null),
      // hidden issue
      run(r6, alphaId, hiddenId, "2026-04-10T14:00:00.000Z", { model: "claude-haiku-4-5", inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }),
    ]);
    await db.insert(costEvents).values({
      companyId,
      agentId: alphaId,
      issueId: rootId,
      heartbeatRunId: r1,
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      model: "claude-haiku-4-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      costCents: 40,
      occurredAt: new Date("2026-04-10T10:01:00.000Z"),
    });
    return { companyId, alphaId, betaId, rootId, childId, otherId, hiddenId, runs: { r1, r2, r3, r4, r5, r6 } };
  }

  it("breaks an issue tree's runs down by agent and by run", async () => {
    const { companyId, alphaId, betaId, rootId, runs } = await seed();
    const summary = await costs.issueTreeSummary(companyId, rootId);

    expect(summary.byRunTotalCount).toBe(4);
    expect(summary.byAgent).toEqual([
      {
        agentId: alphaId, agentName: "Alpha", runCount: 3,
        inputTokens: 1_000_010, cachedInputTokens: 0, outputTokens: 0, tokens: 1_000_010,
        costCents: 40, equivalentCostCents: 100, equivalentUnpricedRunCount: 1,
      },
      {
        agentId: betaId, agentName: "Beta", runCount: 1,
        inputTokens: 0, cachedInputTokens: 0, outputTokens: 200_000, tokens: 200_000,
        costCents: 0, equivalentCostCents: 100, equivalentUnpricedRunCount: 0,
      },
    ]);

    // Most recent first.
    expect(summary.byRun?.map((row) => row.runId)).toEqual([runs.r3, runs.r2, runs.r1, runs.r5]);
    const [mystery, beta, alpha, empty] = summary.byRun!;
    expect(mystery).toMatchObject({ agentName: "Alpha", model: "mystery", tokens: 10, equivalentCostCents: null, costCents: 0 });
    expect(beta).toMatchObject({ agentId: betaId, status: "succeeded", outputTokens: 200_000, equivalentCostCents: 100 });
    expect(alpha).toMatchObject({ costCents: 40, equivalentCostCents: 100, startedAt: "2026-04-10T10:00:00.000Z" });
    expect(empty).toMatchObject({ model: null, tokens: 0, equivalentCostCents: 0 });

    const descendants = await costs.issueTreeSummary(companyId, rootId, { excludeRoot: true });
    expect(descendants.byRunTotalCount).toBe(2);
    expect(descendants.byRun?.map((row) => row.runId)).toEqual([runs.r3, runs.r2]);
  });

  it("caps the per-run breakdown at the most recent 50 runs and reports the total", async () => {
    const { companyId, alphaId, otherId } = await seed();
    const base = Date.parse("2026-05-01T00:00:00.000Z");
    await db.insert(heartbeatRuns).values(Array.from({ length: 54 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      agentId: alphaId,
      invocationSource: "on_demand",
      status: "succeeded",
      startedAt: new Date(base + index * 60_000),
      contextSnapshot: { issueId: otherId },
      usageJson: { model: "claude-haiku-4-5", inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 },
    })));
    const summary = await costs.issueTreeSummary(companyId, otherId);
    expect(summary.byRunTotalCount).toBe(55);
    expect(summary.byRun).toHaveLength(50);
    expect(summary.byRun?.[0]?.startedAt).toBe(new Date(base + 53 * 60_000).toISOString());
  });

  it("returns all-time totals for a batch of issue ids in one call", async () => {
    const { companyId, rootId, childId, otherId, hiddenId } = await seed();
    const rows = await costs.byIssueIds(companyId, [rootId, childId, otherId, hiddenId, randomUUID(), "not-a-uuid", rootId]);
    const byId = new Map(rows.map((row) => [row.issueId, row]));

    expect(rows).toHaveLength(3);
    // The task's own runs only, not its sub-tasks.
    expect(byId.get(rootId)).toEqual({
      issueId: rootId, runCount: 2, inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0,
      costCents: 40, equivalentCostCents: 100, equivalentUnpricedRunCount: 0,
    });
    expect(byId.get(childId)).toMatchObject({ runCount: 2, outputTokens: 200_000, inputTokens: 10, costCents: 0, equivalentCostCents: 100, equivalentUnpricedRunCount: 1 });
    expect(byId.get(otherId)).toMatchObject({ runCount: 1, equivalentCostCents: 100 });
    expect(byId.has(hiddenId)).toBe(false);
  });

  it("does not read another company's issues", async () => {
    const { rootId } = await seed();
    expect(await costs.byIssueIds(randomUUID(), [rootId])).toEqual([]);
    expect(await costs.byIssueIds(randomUUID(), [])).toEqual([]);
  });
});
