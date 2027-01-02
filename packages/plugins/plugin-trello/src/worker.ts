import { PLUGIN_RPC_ERROR_CODES, definePlugin, runWorker, type PluginContext } from "@paperclipai/plugin-sdk";
import { createTrelloClient } from "./auth.js";
import { connectorInstanceId, parseConfig, type TrelloConnectorConfig } from "./config.js";
import { HealthStore, LinkStore, emptyHealth, recordError } from "./link-store.js";
import { PLUGIN_ID, SYNC_JOB_KEY } from "./manifest.js";
import { unusableRoutingTargets } from "./routing.js";
import { SyncEngine } from "./sync-engine.js";
import type { FetchLike, RateLimiter } from "./trello-client.js";

export interface TrelloPluginOptions {
  fetch?: FetchLike;
  now?: () => Date;
  /** Overrides the per-token rate limiter (tests). */
  limiter?: RateLimiter;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requireStr(params: Record<string, unknown>, key: string): string {
  const value = str(params[key]);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

/** A company-less host call for a company the plugin is not configured for. */
export function isCompanyScopeDenied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED) return true;
  const message = error instanceof Error ? error.message : "";
  return /is not allowed to perform "[^"]+": (?:company context is required|requested company|the current invocation is scoped)/.test(message);
}

export function createTrelloPlugin(options: TrelloPluginOptions = {}) {
  const locks = new Map<string, Promise<unknown>>();
  const now = options.now ?? (() => new Date());

  function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    locks.set(key, next.catch(() => undefined));
    return next;
  }

  async function loadConfig(ctx: PluginContext, companyId: string): Promise<TrelloConnectorConfig | null> {
    const parsed = parseConfig(await ctx.config.get(companyId));
    if (!parsed.config.enabled) return null;
    if (parsed.errors.length > 0) {
      const store = new HealthStore(ctx, companyId, connectorInstanceId(companyId, parsed.config));
      const health = await store.read();
      recordError(health, { category: "config_invalid", message: parsed.errors.join("; "), at: now().toISOString() });
      await store.write(health);
      ctx.logger.warn("trello connector config invalid", { companyId, errors: parsed.errors });
      return null;
    }
    return parsed.config;
  }

  async function withEngine<T>(ctx: PluginContext, companyId: string, fn: (engine: SyncEngine) => Promise<T>): Promise<T | null> {
    return serialize(companyId, async () => {
      const config = await loadConfig(ctx, companyId);
      if (!config) return null;
      const fetchImpl: FetchLike = options.fetch ?? ((url, init) => ctx.http.fetch(url, init));
      let engine: SyncEngine | null = null;
      try {
        const client = await createTrelloClient(ctx, companyId, config, fetchImpl, options.limiter);
        engine = await SyncEngine.open({ ctx, pluginId: ctx.manifest.id ?? PLUGIN_ID, companyId, config, client, now });
        return await fn(engine);
      } catch (error) {
        const store = new HealthStore(ctx, companyId, connectorInstanceId(companyId, config));
        const health = engine?.health ?? (await store.read());
        const category = typeof error === "object" && error !== null && "category" in error ? (error as { category: never }).category : "provider_request";
        recordError(health, { category, message: error instanceof Error ? error.message : String(error), at: now().toISOString() });
        if (!engine) await store.write(health);
        throw error;
      } finally {
        if (engine) await engine.close();
      }
    });
  }

  async function configuredCompanies(ctx: PluginContext, hostCompanyIds?: readonly string[]): Promise<string[]> {
    const result: string[] = [];
    const ids = hostCompanyIds ?? (await ctx.companies.list({ limit: 500 })).map((c) => c.id);
    for (const companyId of ids) {
      let raw: Record<string, unknown>;
      try {
        raw = await ctx.config.get(companyId);
      } catch (error) {
        if (isCompanyScopeDenied(error)) continue;
        throw error;
      }
      if (parseConfig(raw).config.enabled) result.push(companyId);
    }
    return result;
  }

  return definePlugin({
    multiCompanyConfig: true,

    async setup(ctx) {
      ctx.jobs.register(SYNC_JOB_KEY, async (job) => {
        const full = job.trigger !== "schedule";
        const companies = await configuredCompanies(ctx, job.companyIds);
        if (companies.length === 0) ctx.logger.info("trello sync skipped: no company has the connector enabled");
        const failures: string[] = [];
        for (const companyId of companies) {
          try {
            const stats = await withEngine(ctx, companyId, async (engine) => ({ ...(await engine.poll(full)), lastError: engine.health.lastError?.message ?? null }));
            if (stats) ctx.logger.info("trello sync finished", { companyId, ...stats });
            if (stats && stats.errors > 0) failures.push(`${companyId}: ${stats.errors} error(s)${stats.lastError ? `, last: ${stats.lastError}` : ""}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.logger.error("trello sync failed", { companyId, error: message });
            failures.push(`${companyId}: ${message}`);
          }
        }
        // Every company is tried first; then a failed poll fails the job run.
        if (failures.length > 0) throw new Error(`trello sync failed for ${failures.join("; ")}`);
      });

      ctx.events.on("issue.updated", async (event) => {
        if (!event.entityId) return;
        try {
          await withEngine(ctx, event.companyId, (engine) => engine.onIssueUpdated(event.entityId as string));
        } catch (error) {
          ctx.logger.warn("trello outbound projection failed", { issueId: event.entityId, error: error instanceof Error ? error.message : String(error) });
        }
      });

      ctx.data.register("health", async (params) => {
        const companyId = requireStr(params, "companyId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        const instanceId = connectorInstanceId(companyId, parsed.config);
        const health = parsed.config.board ? await new HealthStore(ctx, companyId, instanceId).read() : emptyHealth(instanceId);
        // #287: configured targets that cannot take work, read live so the panel shows them before the next poll.
        const agents = (await ctx.agents.list({ companyId, limit: 500 })).map((a) => ({ id: a.id, name: a.name, urlKey: a.urlKey, status: a.status }));
        const routingTargetWarnings = unusableRoutingTargets(parsed.config, agents);
        return { enabled: parsed.config.enabled, configErrors: parsed.errors, configWarnings: parsed.warnings, routingTargetWarnings, health };
      });

      ctx.data.register("links", async (params) => {
        const companyId = requireStr(params, "companyId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        const links = await new LinkStore(ctx, companyId, parsed.config.board).list();
        return links.map((l) => ({
          cardId: l.cardId,
          cardKey: l.cardKey,
          cardUrl: l.cardUrl,
          list: l.listName,
          issueId: l.issueId,
          status: l.status,
          statusDetail: l.statusDetail,
          syncMode: l.syncMode,
          routing: l.routing,
          lastInboundAt: l.lastInboundAt,
          lastOutboundAt: l.lastOutboundAt,
        }));
      });

      ctx.data.register("issue-link", async (params) => {
        const companyId = requireStr(params, "companyId");
        const issueId = requireStr(params, "issueId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        return (await new LinkStore(ctx, companyId, parsed.config.board).getByIssue(issueId)) ?? null;
      });

      ctx.actions.register("sync-now", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.poll(params.full === true));
      });

      ctx.actions.register("pause-link", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.setPaused(requireStr(params, "cardId"), true));
      });

      ctx.actions.register("resume-link", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.setPaused(requireStr(params, "cardId"), false));
      });

      ctx.actions.register("unlink", async (params) => {
        const companyId = requireStr(params, "companyId");
        return withEngine(ctx, companyId, (engine) => engine.unlink(requireStr(params, "cardId")));
      });
    },

    async onValidateConfig(config) {
      const parsed = parseConfig(config);
      return { ok: parsed.errors.length === 0, errors: parsed.errors, warnings: parsed.warnings };
    },

    async onHealth() {
      return { status: "ok", message: "Trello connector worker is running" };
    },
  });
}

const plugin = createTrelloPlugin();

export default plugin;
runWorker(plugin, import.meta.url);
