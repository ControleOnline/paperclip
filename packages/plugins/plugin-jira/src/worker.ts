import { PLUGIN_RPC_ERROR_CODES, definePlugin, runWorker, type PluginContext, type PluginWebhookInput } from "@paperclipai/plugin-sdk";
import { SecretCache, createJiraClient } from "./auth.js";
import { parseConfig, type JiraConnectorConfig } from "./config.js";
import type { FetchLike } from "./jira-client.js";
import { HealthStore, LinkStore, emptyHealth, recordError } from "./link-store.js";
import { DEPLOY_HLG_JOB_KEY, DEPLOY_PROD_JOB_KEY, PLUGIN_ID, SYNC_JOB_KEY } from "./manifest.js";
import { parseDeployConfig } from "./deploy/config.js";
import { defaultExec, type ExecFn } from "./deploy/exec.js";
import { claimSlot, jobConfig, runDeployHlg, runDeployProd, type DeployKind } from "./deploy/jobs.js";
import type { ProbeFn } from "./deploy/prod.js";
import { SyncEngine } from "./sync-engine.js";
import { parseWebhook, verifySignature } from "./webhook.js";

export interface JiraPluginOptions {
  fetch?: FetchLike;
  now?: () => Date;
  /** Delay before the first retry of a failed outbound projection; it doubles per attempt. */
  outboundRetryBaseMs?: number;
  /** Runs git/ssh/composer for the deploy jobs (#233); tests inject a fake. */
  exec?: ExecFn;
  /** HTTP status of the post-deploy validation URL; tests inject a fake. */
  probe?: ProbeFn;
}

const OUTBOUND_RETRY_BASE_MS = 30_000;
const OUTBOUND_RETRY_ATTEMPTS = 6;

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

export function createJiraPlugin(options: JiraPluginOptions = {}) {
  let host: PluginContext | null = null;
  const locks = new Map<string, Promise<unknown>>();
  const now = options.now ?? (() => new Date());
  const secrets = new SecretCache(() => now().getTime());
  const retryBaseMs = options.outboundRetryBaseMs ?? OUTBOUND_RETRY_BASE_MS;
  /** Outbound projections that failed, per company: issue id -> attempts (#61). */
  const pendingProjections = new Map<string, Map<string, number>>();

  function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    locks.set(key, next.catch(() => undefined));
    return next;
  }

  async function loadConfig(ctx: PluginContext, companyId: string): Promise<JiraConnectorConfig | null> {
    const parsed = parseConfig(await ctx.config.get(companyId));
    if (!parsed.config.enabled) return null;
    if (parsed.errors.length > 0) {
      const store = new HealthStore(ctx, companyId, `jira:${parsed.config.siteHost}:${companyId}`);
      const health = await store.read();
      recordError(health, { category: "config_invalid", message: parsed.errors.join("; "), at: now().toISOString() });
      await store.write(health);
      ctx.logger.warn("jira connector config invalid", { companyId, errors: parsed.errors });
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
        const client = await createJiraClient(ctx, companyId, config, fetchImpl, secrets);
        engine = await SyncEngine.open({ ctx, pluginId: ctx.manifest.id ?? PLUGIN_ID, companyId, config, client, now });
        const errorsBefore = engine.health.errors.length;
        const result = await fn(engine);
        // Jira rejected the token: resolve a fresh one next time.
        if (engine.health.errors.slice(errorsBefore).some((e) => e.category === "provider_auth")) secrets.forget(companyId);
        return result;
      } catch (error) {
        if (typeof error === "object" && error !== null && (error as { category?: unknown }).category === "provider_auth") secrets.forget(companyId);
        const store = new HealthStore(ctx, companyId, `jira:${config.siteHost}:${companyId}`);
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

  /**
   * Projects a Paperclip status change to Jira. A failed projection (the host
   * rate-limiting secret resolution, Jira throttling) is retried with backoff
   * and again on every sync until it goes through (#61).
   */
  async function projectIssue(ctx: PluginContext, companyId: string, issueId: string): Promise<void> {
    try {
      await withEngine(ctx, companyId, (engine) => engine.onIssueUpdated(issueId));
      pendingProjections.get(companyId)?.delete(issueId);
    } catch (error) {
      let queue = pendingProjections.get(companyId);
      if (!queue) pendingProjections.set(companyId, (queue = new Map()));
      const attempts = (queue.get(issueId) ?? 0) + 1;
      queue.set(issueId, attempts);
      const retryInMs = attempts <= OUTBOUND_RETRY_ATTEMPTS ? retryBaseMs * 2 ** (attempts - 1) : null;
      ctx.logger.warn("jira outbound projection failed", {
        issueId,
        error: error instanceof Error ? error.message : String(error),
        attempts,
        retryInMs: retryInMs ?? "next sync",
      });
      if (retryInMs === null) return;
      const timer = setTimeout(() => {
        if (pendingProjections.get(companyId)?.has(issueId)) void projectIssue(ctx, companyId, issueId);
      }, retryInMs);
      (timer as { unref?: () => void }).unref?.();
    }
  }

  async function companyIds(ctx: PluginContext): Promise<string[]> {
    const companies = await ctx.companies.list({ limit: 500 });
    return companies.map((c) => c.id);
  }

  /**
   * Companies with an enabled Jira config that this (company-less) invocation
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
    // A host that hands the job its configured companies spares the probe of
    // every company; a webhook uses the companies whose config was delivered.
    // Only a worker that has seen neither lists every company.
    const ids = hostCompanyIds ?? (deliveredCompanies.size > 0 ? [...deliveredCompanies] : await companyIds(ctx));
    for (const companyId of ids) {
      let raw: Record<string, unknown>;
      try {
        raw = await ctx.config.get(companyId);
      } catch (error) {
        if (isCompanyScopeDenied(error)) {
          ctx.logger.debug("jira connector not configured for company; skipping", { companyId });
          continue;
        }
        throw error;
      }
      const parsed = parseConfig(raw);
      if (parsed.config.enabled) result.push({ companyId, config: parsed });
    }
    return result;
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
        if (companies.length === 0) ctx.logger.info("jira sync skipped: no company has the connector enabled");
        const failures: string[] = [];
        for (const { companyId } of companies) {
          try {
            const stats = await withEngine(ctx, companyId, async (engine) => {
              const result = await engine.poll(full);
              for (const issueId of [...(pendingProjections.get(companyId)?.keys() ?? [])]) {
                try {
                  await engine.onIssueUpdated(issueId);
                  pendingProjections.get(companyId)?.delete(issueId);
                } catch {
                  result.errors += 1;
                }
              }
              return { ...result, lastError: engine.health.lastError?.message ?? null };
            });
            if (stats) ctx.logger.info("jira sync finished", { companyId, ...stats });
            // A failed poll fails the run (#49); issues that failed in a sync
            // that ran are logged as warnings and retried next cycle (#82).
            if (stats?.failed) failures.push(`${companyId}: ${stats.errors} error(s)${stats.lastError ? `, last: ${stats.lastError}` : ""}`);
            else if (stats && stats.errors > 0) ctx.logger.warn("jira sync finished with issue errors", { companyId, errors: stats.errors, lastError: stats.lastError });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.logger.error("jira sync failed", { companyId, error: message });
            failures.push(`${companyId}: ${message}`);
          }
        }
        // Every company is tried first; then a failed poll fails the job run,
        // so the run history shows it instead of "succeeded" (#49).
        if (failures.length > 0) throw new Error(`jira sync failed for ${failures.join("; ")}`);
      });

      /**
       * Deterministic deploy jobs (#233), no agent and no AI. The host ticks
       * them every few minutes in UTC; each company runs its own schedule and
       * time zone once per slot. A manual run executes immediately.
       */
      const exec = options.exec ?? defaultExec;
      const probe: ProbeFn =
        options.probe ??
        (async (url) => (await ctx.http.fetch(url, { method: "GET", redirect: "manual" } as RequestInit)).status);
      const runDeploy = async (kind: DeployKind, job: { trigger: string; companyIds?: readonly string[] }) => {
        const label = kind === "hlg" ? "deploy HLG" : "deploy PROD";
        const companies = await configuredCompanies(ctx, job.companyIds);
        const failures: string[] = [];
        for (const { companyId, config: parsed } of companies) {
          const raw = await ctx.config.get(companyId);
          const deploy = parseDeployConfig(raw);
          const settings = jobConfig(deploy, kind);
          if (!settings.enabled) continue;
          if (deploy.errors.length > 0 || parsed.errors.length > 0) {
            failures.push(`${companyId}: config invalid: ${[...parsed.errors, ...deploy.errors].join("; ")}`);
            continue;
          }
          const at = now();
          if (job.trigger === "schedule" && !(await claimSlot(ctx, companyId, kind, settings, at))) continue;
          try {
            const report = await serialize(`deploy:${companyId}`, async () => {
              const fetchImpl: FetchLike = options.fetch ?? ((url, init) => ctx.http.fetch(url, init));
              const client = await createJiraClient(ctx, companyId, parsed.config, fetchImpl, secrets);
              const deps = { ctx, companyId, client, exec, probe, now: at };
              return kind === "hlg" ? runDeployHlg(deps, deploy.hlg) : runDeployProd(deps, deploy.prod);
            });
            ctx.logger.info(`jira ${label} finished`, { companyId, ...report });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.logger.error(`jira ${label} failed`, { companyId, error: message });
            failures.push(`${companyId}: ${message}`);
          }
        }
        if (failures.length > 0) throw new Error(`jira ${label} failed for ${failures.join("; ")}`);
      };
      ctx.jobs.register(DEPLOY_HLG_JOB_KEY, (job) => runDeploy("hlg", job));
      ctx.jobs.register(DEPLOY_PROD_JOB_KEY, (job) => runDeploy("prod", job));

      ctx.events.on("issue.updated", async (event) => {
        if (!event.entityId) return;
        await projectIssue(ctx, event.companyId, event.entityId);
      });

      ctx.data.register("health", async (params) => {
        const companyId = requireStr(params, "companyId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        const instanceId = `jira:${parsed.config.siteHost}:${companyId}`;
        const health = parsed.config.siteHost ? await new HealthStore(ctx, companyId, instanceId).read() : emptyHealth(instanceId);
        return { enabled: parsed.config.enabled, configErrors: parsed.errors, configWarnings: parsed.warnings, health };
      });

      ctx.data.register("links", async (params) => {
        const companyId = requireStr(params, "companyId");
        const parsed = parseConfig(await ctx.config.get(companyId));
        const links = await new LinkStore(ctx, companyId, parsed.config.siteHost).list();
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
        return (await new LinkStore(ctx, companyId, parsed.config.siteHost).getByIssue(issueId)) ?? null;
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
        if (hint.siteHost && hint.siteHost !== config.siteHost && hint.siteHost !== "api.atlassian.com") continue;
        let verified = false;
        if (config.webhookSecret) {
          const secret = await ctx.secrets.resolve(config.webhookSecret, { companyId, configPath: "webhookSecret" });
          if (!verifySignature(input.rawBody, input.headers, secret)) {
            const store = new HealthStore(ctx, companyId, `jira:${config.siteHost}:${companyId}`);
            const health = await store.read();
            recordError(health, { category: "webhook_signature", message: `rejected webhook ${input.requestId}`, at: now().toISOString() });
            await store.write(health);
            continue;
          }
          verified = true;
        }
        await withEngine(ctx, companyId, async (engine) => {
          engine.health.lastWebhookAt = now().toISOString();
          engine.health.webhookVerified = verified;
          return engine.applyHint(hint.issueId);
        });
      }
    },

    async onConfigChanged(_config, context) {
      const ctx = host;
      const companyId = context?.companyId ?? null;
      if (companyId) deliveredCompanies.add(companyId);
      if (!ctx || !companyId) return;
      // Saving the delivery or reviewer agent applies it to imported issues
      // that have not started yet.
      try {
        const result = await withEngine(ctx, companyId, (engine) => engine.applyAssignmentConfig());
        if (result) ctx.logger.info("jira assignment config applied", { companyId, ...result });
      } catch (error) {
        ctx.logger.warn("jira assignment config not applied", { companyId, error: error instanceof Error ? error.message : String(error) });
      }
    },

    async onValidateConfig(config) {
      const parsed = parseConfig(config);
      const errors = [...parsed.errors, ...parseDeployConfig(config ?? {}).errors];
      return { ok: errors.length === 0, errors, warnings: parsed.warnings };
    },

    async onHealth() {
      return { status: "ok", message: "Jira connector worker is running" };
    },
  });
}

const plugin = createJiraPlugin();

export default plugin;
runWorker(plugin, import.meta.url);
