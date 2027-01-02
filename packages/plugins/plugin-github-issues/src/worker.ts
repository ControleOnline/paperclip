import { PLUGIN_RPC_ERROR_CODES, definePlugin, runWorker, type PluginContext, type PluginWebhookInput } from "@paperclipai/plugin-sdk";
import { clearSecretCache, createGitHubClient, resolveSecretCached } from "./auth.js";
import { AuthFailureTracker } from "./auth-failure-streak.js";
import { connectorInstanceId, normalizeName, parseConfig, type GitHubConnectorConfig } from "./config.js";
import type { FetchLike, GitHubClient } from "./github-client.js";
import { applyGovernance, parseBoard, type GovernanceBoard } from "./governance.js";
import type { ErrorCategory } from "./types.js";
import { HealthStore, LinkStore, emptyHealth, recordError } from "./link-store.js";
import { PLUGIN_ID, SYNC_JOB_KEY } from "./manifest.js";
import { SyncEngine, linkScope } from "./sync-engine.js";
import { parseWebhook, verifySignature, type WebhookHint } from "./webhook.js";
import { Watchdog } from "./watchdog.js";
import { RateBudget } from "./rate-budget.js";
import { WebhookPromotionGate } from "./backlog-promotion.js";

export interface GitHubIssuesPluginOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

const RESOLUTIONS = ["keep_external", "dismiss", "unlink"] as const;

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Host calls made outside a company-scoped invocation (scheduled jobs, webhooks)
 * are only admitted for companies the plugin is configured for. For any other
 * company the host answers with an invocation-scope denial
 * ("company context is required"), which here just means "not configured".
 */
export function isCompanyScopeDenied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED) return true;
  const message = error instanceof Error ? error.message : "";
  return /is not allowed to perform "[^"]+": (?:company context is required|requested company|the current invocation is scoped)/.test(message);
}

function requireStr(params: Record<string, unknown>, key: string): string {
  const value = str(params[key]);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

export function createGitHubIssuesPlugin(options: GitHubIssuesPluginOptions = {}) {
  let host: PluginContext | null = null;
  const locks = new Map<string, Promise<unknown>>();
  const now = options.now ?? (() => new Date());

  // paperclip#348: a webhook that arrives while the scheduled sync holds the
  // company lock does not wait behind it. The host times the webhook call out
  // after 30 s and a poll takes minutes, so the hint would fail and the hand-off
  // would wait for the next poll. The hint is kept here and the running sync
  // applies it before it releases the lock, inside its own job scope.
  const syncing = new Set<string>();
  // #437: consecutive sync runs with a rejected GitHub credential, per company.
  const authFailures = new AuthFailureTracker();
  // paperclip#435: one rate budget per company connector, shared by the sync
  // and the webhooks (same installation): a refusal seen by one is respected
  // by the others, and the usage report covers both.
  const budgets = new Map<string, RateBudget>();
  const budgetOf = (companyId: string, config: GitHubConnectorConfig) => {
    const key = `${companyId}:${config.authMode}:${config.apiBaseUrl}`;
    let budget = budgets.get(key);
    if (!budget) {
      budget = new RateBudget(() => now().getTime());
      budgets.set(key, budget);
    }
    return budget;
  };
  const webhookPromotion = new WebhookPromotionGate(() => now().getTime());
  const pendingHints = new Map<string, Map<string, { hint: WebhookHint; verified: boolean }>>();

  function deferHint(companyId: string, hint: WebhookHint, verified: boolean): void {
    const key = hint.repository && hint.number ? `${hint.repository.toLowerCase()}#${hint.number}` : `node:${hint.nodeId ?? ""}`;
    const queue = pendingHints.get(companyId) ?? new Map();
    queue.set(key, { hint, verified });
    pendingHints.set(companyId, queue);
  }

  async function drainHints(companyId: string, engine: SyncEngine): Promise<number> {
    let applied = 0;
    for (;;) {
      const queue = pendingHints.get(companyId);
      if (!queue || queue.size === 0) break;
      pendingHints.delete(companyId);
      for (const { hint, verified } of queue.values()) {
        try {
          engine.health.lastWebhookAt = now().toISOString();
          engine.health.webhookVerified = verified;
          await engine.applyHint(hint);
          applied += 1;
        } catch (error) {
          engine.health.warnings.push(`deferred webhook failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return applied;
  }

  function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    locks.set(key, next.catch(() => undefined));
    return next;
  }

  // ControleOnline fork (#45): the governance board is read at most every
  // few minutes per company; a failed read keeps the last good board.
  const boards = new Map<string, { key: string; at: number; board: GovernanceBoard }>();
  const BOARD_TTL_MS = 5 * 60_000;
  const rawConfigs = new Map<string, Record<string, unknown>>();

  async function governed(companyId: string, config: GitHubConnectorConfig, client: GitHubClient): Promise<{ config: GitHubConnectorConfig; warnings: string[] }> {
    const source = config.governance;
    if (!source) return { config, warnings: [] };
    const key = `${source.repository}:${source.path}:${source.ref ?? ""}`;
    const cached = boards.get(companyId);
    let board = cached?.key === key ? cached.board : null;
    const warnings: string[] = [];
    if (!board || now().getTime() - (cached?.at ?? 0) > BOARD_TTL_MS) {
      try {
        const raw = await client.fileJson(source.repository, source.path, source.ref);
        if (raw === null) throw new Error("file not found");
        const parsed = parseBoard(raw);
        if (!parsed.board) throw new Error(parsed.errors.join("; "));
        board = parsed.board;
        boards.set(companyId, { key, at: now().getTime(), board });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        warnings.push(`governance: could not read ${source.repository}/${source.path} (${reason}); ${board ? "using the last board read" : "using the panel config"}`);
      }
    }
    if (!board) return { config, warnings };
    const applied = applyGovernance(config, board, rawConfigs.get(companyId) ?? {}, source.overrides);
    return { config: applied.config, warnings: [...warnings, ...applied.warnings] };
  }

  async function loadConfig(ctx: PluginContext, companyId: string): Promise<GitHubConnectorConfig | null> {
    const raw = await ctx.config.get(companyId);
    rawConfigs.set(companyId, raw ?? {});
    const parsed = parseConfig(raw);
    if (!parsed.config.enabled) return null;
    if (parsed.errors.length > 0) {
      const store = new HealthStore(ctx, companyId, connectorInstanceId(companyId, parsed.config));
      const health = await store.read();
      recordError(health, { category: "config_invalid", message: parsed.errors.join("; "), at: now().toISOString() });
      await store.write(health);
      ctx.logger.warn("github issues connector config invalid", { companyId, errors: parsed.errors });
      return null;
    }
    return parsed.config;
  }

  async function withEngine<T>(ctx: PluginContext, companyId: string, fn: (engine: SyncEngine) => Promise<T>): Promise<T | null> {
    return serialize(companyId, async () => {
      const panelConfig = await loadConfig(ctx, companyId);
      if (!panelConfig) return null;
      let config = panelConfig;
      const fetchImpl: FetchLike = options.fetch ?? ((url, init) => ctx.http.fetch(url, init));
      let engine: SyncEngine | null = null;
      try {
        const client = await createGitHubClient(ctx, companyId, config, fetchImpl, budgetOf(companyId, config));
        const governance = await governed(companyId, config, client);
        config = governance.config;
        engine = await SyncEngine.open({ ctx, pluginId: ctx.manifest.id ?? PLUGIN_ID, companyId, config, client, now });
        engine.health.warnings.push(...governance.warnings);
        return await fn(engine);
      } catch (error) {
        const store = new HealthStore(ctx, companyId, connectorInstanceId(companyId, config));
        const health = engine?.health ?? (await store.read());
        const category: ErrorCategory = typeof error === "object" && error !== null && "category" in error ? (error as { category: ErrorCategory }).category : "provider_request";
        recordError(health, { category, message: error instanceof Error ? error.message : String(error), at: now().toISOString() });
        // A rejected or rotated token must not stay cached.
        if (category === "provider_auth") clearSecretCache();
        if (!engine) await store.write(health);
        throw error;
      } finally {
        if (engine) await engine.close();
      }
    });
  }

  async function companyIds(ctx: PluginContext): Promise<string[]> {
    const companies = await ctx.companies.list({ limit: 500 });
    return companies.map((c) => c.id);
  }

  /**
   * Companies with an enabled GitHub Issues config that this (company-less) invocation
   * may act on. Every later host call passes the company id explicitly, so the
   * host resolves it to that company's scope.
   */
  // ControleOnline fork (#81): companies whose config the host delivered
  // (startup replay and saves), so a webhook does not probe every company.
  const deliveredCompanies = new Set<string>();

  async function configuredCompanies(
    ctx: PluginContext,
    hostCompanyIds?: readonly string[],
  ): Promise<Array<{ companyId: string; config: ReturnType<typeof parseConfig> }>> {
    const result: Array<{ companyId: string; config: ReturnType<typeof parseConfig> }> = [];
    // The scheduled job gets the configured companies from the host (#81):
    // probing a company without config made the host log a config.get error
    // on every run. A webhook uses the companies whose config was delivered;
    // only a worker that has seen none falls back to listing every company.
    const ids = hostCompanyIds ?? (deliveredCompanies.size > 0 ? [...deliveredCompanies] : await companyIds(ctx));
    for (const companyId of ids) {
      let raw: Record<string, unknown>;
      try {
        raw = await ctx.config.get(companyId);
      } catch (error) {
        if (isCompanyScopeDenied(error)) {
          ctx.logger.debug("github issues connector not configured for company; skipping", { companyId });
          continue;
        }
        throw error;
      }
      const parsed = parseConfig(raw);
      if (parsed.config.enabled) result.push({ companyId, config: parsed });
    }
    return result;
  }

  // ControleOnline fork (#198): after each scheduled poll, alert the board
  // when the queue stalls or a task's status diverges from GitHub. A failed
  // check never fails the poll; it becomes a health warning.
  async function runWatchdog(ctx: PluginContext, companyId: string, engine: SyncEngine): Promise<void> {
    try {
      const result = await new Watchdog({
        ctx,
        pluginId: ctx.manifest.id ?? PLUGIN_ID,
        companyId,
        config: engine.config,
        now,
        links: () => engine.links.list(),
        link: (externalTaskId) => engine.links.get(externalTaskId),
        projectStatus: (issueId) => engine.onIssueUpdated(issueId),
        refreshLink: (link) => engine.refreshLink(link),
        warn: (message) => engine.health.warnings.push(message),
      }).run();
      if (Object.values(result.alerts).some((a) => a !== "unchanged") || result.drift.length > 0) {
        ctx.logger.info("github issues watchdog", { companyId, alerts: result.alerts, staleTodo: result.staleTodo.length, idleQueue: result.idleQueue, drift: result.drift.length });
      }
    } catch (error) {
      engine.health.warnings.push(`watchdog failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return definePlugin({
    // Every handler reads the config of the company it acts on, so one worker
    // serves every configured company.
    multiCompanyConfig: true,

    async setup(ctx) {
      host = ctx;

      ctx.jobs.register(SYNC_JOB_KEY, async (job) => {
        const full = job.trigger !== "schedule";
        const companies = await configuredCompanies(ctx, job.companyIds);
        if (companies.length === 0) ctx.logger.info("github issues sync skipped: no company has the connector enabled");
        const failures: string[] = [];
        for (const { companyId } of companies) {
          try {
            syncing.add(companyId);
            const stats = await withEngine(ctx, companyId, async (engine) => {
              try {
                const pollStartedAt = now().toISOString();
                const polled = await engine.poll(full);
                // #437: the poll records a listing 401/403 as a stats error instead of throwing.
                const pollError = engine.health.lastError;
                const authRejected = pollError?.category === "provider_auth" && pollError.at >= pollStartedAt ? pollError.message : null;
                await runWatchdog(ctx, companyId, engine);
                // From here new webhooks queue on the lock again; the hints
                // that arrived during the poll are applied before it is released.
                syncing.delete(companyId);
                const deferredHints = await drainHints(companyId, engine);
                // paperclip#435: what the connector spent on GitHub since the last
                // sync (this poll and the webhooks in between), per resource and
                // per operation, with the remaining GitHub reported.
                const githubUsage = engine.reportGitHubUsage();
                return { ...polled, deferredHints, lastError: engine.health.lastError?.message ?? null, authRejected, githubUsage };
              } finally {
                syncing.delete(companyId);
              }
            }).finally(() => syncing.delete(companyId));
            if (stats?.authRejected) {
              const streak = authFailures.recordFailure(companyId, stats.authRejected, now().toISOString());
              ctx.logger.error("github issues sync rejected by GitHub", { companyId, error: stats.authRejected, authFailureStreak: streak.count });
            } else if (stats) {
              authFailures.reset(companyId);
            }
            if (stats) ctx.logger.info("github issues sync finished", { companyId, ...stats });
            if (stats && stats.errors > 0) failures.push(`${companyId}: ${stats.errors} error(s)${stats.lastError ? `, last: ${stats.lastError}` : ""}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // #437: a rejected credential accumulates a streak that onHealth reports.
            const category = typeof error === "object" && error !== null && "category" in error ? (error as { category: unknown }).category : null;
            if (category === "provider_auth") {
              const streak = authFailures.recordFailure(companyId, message, now().toISOString());
              ctx.logger.error("github issues sync failed", { companyId, error: message, authFailureStreak: streak.count });
            } else {
              // Another failure says nothing about the credential: the streak stays as is.
              ctx.logger.error("github issues sync failed", { companyId, error: message });
            }
            failures.push(`${companyId}: ${message}`);
          }
        }
        // Every company is tried first; then a failed poll fails the job run,
        // so the run history shows it instead of "succeeded" (#49).
        if (failures.length > 0) throw new Error(`github issues sync failed for ${failures.join("; ")}`);
      });

      // A checkout moves the task to in_progress and emits issue.checked_out, not
      // issue.updated, so the write-back listens to both. A checkout that emits
      // nothing is caught up by the next poll (SyncEngine.catchUpStatus).
      const project = async (event: { entityId?: string | null; companyId: string }) => {
        if (!event.entityId) return;
        try {
          await withEngine(ctx, event.companyId, (engine) => engine.onIssueUpdated(event.entityId as string));
        } catch (error) {
          ctx.logger.warn("github issues outbound projection failed", { issueId: event.entityId, error: error instanceof Error ? error.message : String(error) });
        }
      };
      ctx.events.on("issue.updated", project);
      ctx.events.on("issue.checked_out", project);

      ctx.data.register("health", async (params) => {
        const companyId = requireStr(params, "companyId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        const instanceId = connectorInstanceId(companyId, parsed.config);
        const health = parsed.config.owner ? await new HealthStore(ctx, companyId, instanceId).read() : emptyHealth(instanceId);
        return { enabled: parsed.config.enabled, configErrors: parsed.errors, configWarnings: parsed.warnings, health };
      });

      ctx.data.register("links", async (params) => {
        const companyId = requireStr(params, "companyId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        const links = await new LinkStore(ctx, companyId, linkScope(parsed.config)).list();
        return links.map((l) => ({
          externalKey: l.externalKey,
          externalTaskId: l.externalTaskId,
          externalUrl: l.externalUrl,
          issueId: l.issueId,
          status: l.status,
          statusDetail: l.statusDetail,
          syncMode: l.syncMode,
          runMode: l.runMode,
          routing: l.routing,
          lastInboundAt: l.lastInboundAt,
          lastOutboundAt: l.lastOutboundAt,
          lastReconcileAt: l.lastReconcileAt,
          openConflicts: l.conflicts.filter((c) => c.status === "open"),
        }));
      });

      ctx.data.register("issue-link", async (params) => {
        const companyId = requireStr(params, "companyId");
        const issueId = requireStr(params, "issueId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        return (await new LinkStore(ctx, companyId, linkScope(parsed.config)).getByIssue(issueId)) ?? null;
      });

      ctx.actions.register("sync-now", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.poll(params.full === true));
      });

      ctx.actions.register("pause-link", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.setPaused(requireStr(params, "externalTaskId"), true));
      });

      ctx.actions.register("resume-link", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.setPaused(requireStr(params, "externalTaskId"), false));
      });

      ctx.actions.register("resolve-conflict", async (params) => {
        const companyId = requireStr(params, "companyId");
        const action = requireStr(params, "action") as (typeof RESOLUTIONS)[number];
        if (!RESOLUTIONS.includes(action)) throw new Error(`action must be one of ${RESOLUTIONS.join(", ")}`);
        return withEngine(ctx, companyId, (engine) => engine.resolveConflict(requireStr(params, "externalTaskId"), requireStr(params, "conflictId"), action));
      });
    },

    async onWebhook(input: PluginWebhookInput) {
      const ctx = host;
      if (!ctx) throw new Error("plugin is not set up");
      const hint = parseWebhook(input.rawBody, input.parsedBody, input.headers);
      if (!hint) return;
      for (const { companyId, config: parsed } of await configuredCompanies(ctx)) {
        const config = parsed.config;
        if (parsed.errors.length > 0) continue;
        if (hint.ownerLogin && normalizeName(hint.ownerLogin) !== normalizeName(config.owner)) continue;
        let verified = false;
        if (config.webhookSecret) {
          const secret = await resolveSecretCached(ctx, config.webhookSecret, { companyId, configPath: "webhookSecret" });
          if (!verifySignature(input.rawBody, input.headers, secret)) {
            const store = new HealthStore(ctx, companyId, connectorInstanceId(companyId, config));
            const health = await store.read();
            recordError(health, { category: "webhook_signature", message: `rejected webhook ${input.requestId}`, at: now().toISOString() });
            await store.write(health);
            continue;
          }
          verified = true;
        }
        if (syncing.has(companyId)) {
          deferHint(companyId, hint, verified);
          continue;
        }
        await withEngine(ctx, companyId, async (engine) => {
          engine.health.lastWebhookAt = now().toISOString();
          engine.health.webhookVerified = verified;
          const outcome = await engine.applyHint(hint);
          // #262: a card leaving the last watched column can free the board (never throws).
          // paperclip#435: promotion reads the whole board (REST), so a webhook
          // runs it only for an event that can free a column, at most once per
          // WEBHOOK_PROMOTION_INTERVAL_MS; the 15-minute sync runs it anyway.
          if (webhookPromotion.allow(companyId, hint.eventType)) await engine.promoteBacklog();
          return outcome;
        });
      }
    },

    async onConfigChanged(_config, context) {
      clearSecretCache();
      const ctx = host;
      const companyId = context?.companyId ?? null;
      if (companyId) deliveredCompanies.add(companyId);
      if (!ctx || !companyId) return;
      // Saving the delivery or reviewer agent applies it to imported issues
      // that have not started yet.
      try {
        const result = await withEngine(ctx, companyId, async (engine) => {
          const assignment = await engine.applyAssignmentConfig();
          // #203: admission fields such as Simultaneous tasks apply on save.
          // Poll now so a raised limit admits/dispatches immediately; a lowered
          // limit only stops new admissions and never kills running work.
          const polled = await engine.poll(false);
          return { ...assignment, ...polled };
        });
        if (result) ctx.logger.info("github issues config applied", { companyId, ...result });
      } catch (error) {
        ctx.logger.warn("github issues assignment config not applied", { companyId, error: error instanceof Error ? error.message : String(error) });
      }
    },

    async onValidateConfig(config) {
      const parsed = parseConfig(config);
      return { ok: parsed.errors.length === 0, errors: parsed.errors, warnings: parsed.warnings };
    },

    async onHealth() {
      return authFailures.health();
    },
  });
}

const plugin = createGitHubIssuesPlugin();

export default plugin;
runWorker(plugin, import.meta.url);
