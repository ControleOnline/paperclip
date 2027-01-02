import {
  PLUGIN_RPC_ERROR_CODES,
  definePlugin,
  runWorker,
  type PluginContext,
  type PluginPendingToolAction,
} from "@paperclipai/plugin-sdk";
import { parseConfig, type AutoApproveConfig } from "./config.js";
import { SWEEP_JOB_KEY } from "./manifest.js";
import { evaluate, summarizeArgs } from "./policy.js";

export const REVIEW_REQUESTED_EVENT = "issue.tool_action.review_requested";

type AgentInfo = { id: string; name?: string | null; urlKey?: string | null };

/** A host call for a company the plugin is not enabled for. */
function isCompanyScopeDenied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED) return true;
  const message = error instanceof Error ? error.message : "";
  return /is not allowed to perform "[^"]+": (?:company context is required|requested company|the current invocation is scoped)/.test(message);
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createToolAutoApprovePlugin() {
  // Cards being decided right now (event and sweep can race on the same card).
  const inFlight = new Set<string>();
  // Cards whose approval failed: logged once, retried quietly by the sweep.
  const reportedFailures = new Set<string>();

  async function loadConfig(ctx: PluginContext, companyId: string): Promise<AutoApproveConfig | null> {
    try {
      const config = parseConfig(await ctx.config.get(companyId));
      return config.enabled ? config : null;
    } catch (error) {
      if (isCompanyScopeDenied(error)) return null;
      throw error;
    }
  }

  async function agentInfo(ctx: PluginContext, companyId: string, agentId: string | null, cache: Map<string, AgentInfo | null>) {
    if (!agentId) return null;
    if (cache.has(agentId)) return cache.get(agentId) ?? null;
    let agent: AgentInfo | null = null;
    try {
      const found = await ctx.agents.get(agentId, companyId);
      agent = found ? { id: found.id, name: found.name, urlKey: (found as { urlKey?: string | null }).urlKey ?? null } : null;
    } catch (error) {
      ctx.logger.warn("tool auto-approve: agent lookup failed", { companyId, agentId, error: errorMessage(error) });
    }
    cache.set(agentId, agent);
    return agent;
  }

  async function handle(
    ctx: PluginContext,
    companyId: string,
    config: AutoApproveConfig,
    action: PluginPendingToolAction,
    agents: Map<string, AgentInfo | null>,
  ): Promise<void> {
    if (inFlight.has(action.interactionId)) return;
    const agent = await agentInfo(ctx, companyId, action.requestedByAgentId, agents);
    const decision = evaluate(action, config, agent);
    // Outside the lists: the card stays pending for a human, with no extra notice.
    if (!decision.eligible) return;

    inFlight.add(action.interactionId);
    try {
      const result = await ctx.issues.approveToolAction({
        companyId,
        issueId: action.issueId,
        interactionId: action.interactionId,
        actorUserId: config.approverUserId,
        rememberAction: config.rememberAction,
      });
      const tool = action.toolDisplayName ?? action.toolName;
      const agentLabel = agent?.name ?? action.requestedByAgentId ?? "desconhecido";
      const metadata = {
        source: "tool-auto-approve",
        toolName: action.toolName,
        appDisplayName: action.appDisplayName,
        risk: action.risk,
        agentId: action.requestedByAgentId,
        agentName: agent?.name ?? null,
        interactionId: action.interactionId,
        actionRequestId: action.actionRequestId,
        issueIdentifier: action.issueIdentifier,
        approverUserId: result.approverUserId,
        rememberedAction: result.rememberedAction,
        executionStatus: result.executionStatus,
        errorCode: result.errorCode,
        argumentsSummary: summarizeArgs(action.argumentsSummary),
        decidedAt: new Date().toISOString(),
      };
      if (result.outcome === "approved") {
        reportedFailures.delete(action.interactionId);
        await ctx.activity.log({
          companyId,
          entityType: "issue",
          entityId: action.issueId,
          message: `Ação de ferramenta aprovada automaticamente: ${tool} · agente ${agentLabel} · ${metadata.argumentsSummary}`,
          metadata,
        });
      } else if (result.outcome === "target_changed") {
        await ctx.activity.log({
          companyId,
          entityType: "issue",
          entityId: action.issueId,
          message: `Alvo alterado: card dispensado, agente acordado para refazer · ${tool} · agente ${agentLabel}`,
          metadata,
        });
      } else if (result.outcome === "failed" && !reportedFailures.has(action.interactionId)) {
        reportedFailures.add(action.interactionId);
        ctx.logger.warn("tool auto-approve: approval refused", { companyId, ...metadata, errorMessage: result.errorMessage });
        await ctx.activity.log({
          companyId,
          entityType: "issue",
          entityId: action.issueId,
          message: `Aprovação automática não aplicada (${result.errorCode ?? "erro"}): ${tool} · agente ${agentLabel}. O card segue pendente para um humano.`,
          metadata: { ...metadata, errorMessage: result.errorMessage },
        });
      }
    } catch (error) {
      ctx.logger.warn("tool auto-approve: approval call failed", {
        companyId,
        issueId: action.issueId,
        interactionId: action.interactionId,
        error: errorMessage(error),
      });
    } finally {
      inFlight.delete(action.interactionId);
    }
  }

  async function sweepCompany(ctx: PluginContext, companyId: string, issueId?: string, interactionId?: string) {
    const config = await loadConfig(ctx, companyId);
    if (!config) return 0;
    const pending = await ctx.issues.listPendingToolActions({ companyId, issueId });
    const agents = new Map<string, AgentInfo | null>();
    let seen = 0;
    for (const action of pending) {
      if (interactionId && action.interactionId !== interactionId) continue;
      seen += 1;
      await handle(ctx, companyId, config, action, agents);
    }
    return seen;
  }

  return definePlugin({
    multiCompanyConfig: true,

    async setup(ctx) {
      ctx.events.on(REVIEW_REQUESTED_EVENT, async (event) => {
        const payload = (event.payload ?? {}) as { interactionId?: unknown };
        const interactionId = typeof payload.interactionId === "string" ? payload.interactionId : undefined;
        if (!event.companyId || !event.entityId) return;
        try {
          await sweepCompany(ctx, event.companyId, event.entityId, interactionId);
        } catch (error) {
          ctx.logger.warn("tool auto-approve: event handling failed", { companyId: event.companyId, error: errorMessage(error) });
        }
      });

      ctx.jobs.register(SWEEP_JOB_KEY, async (job) => {
        const ids = job.companyIds ?? (await ctx.companies.list({ limit: 500 })).map((company) => company.id);
        const failures: string[] = [];
        for (const companyId of ids) {
          try {
            await sweepCompany(ctx, companyId);
          } catch (error) {
            if (isCompanyScopeDenied(error)) continue;
            failures.push(`${companyId}: ${errorMessage(error)}`);
          }
        }
        if (failures.length > 0) throw new Error(`tool auto-approve sweep failed for ${failures.join("; ")}`);
      });
    },

    async onHealth() {
      return { status: "ok", message: "Aprovação automática de cards de ferramenta ativa" };
    },
  });
}

const plugin = createToolAutoApprovePlugin();
export default plugin;
runWorker(plugin, import.meta.url);
