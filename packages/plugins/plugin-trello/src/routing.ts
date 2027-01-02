import { normalizeName, type TrelloConnectorConfig } from "./config.js";
import type { ExternalCard, RoutingRuleKind } from "./types.js";

export interface RoutableAgent {
  id: string;
  name: string;
  urlKey: string;
  status: string;
}

export interface RoutingDecision {
  agentId: string | null;
  ruleKind: RoutingRuleKind;
  unresolved: boolean;
  warnings: string[];
}

export const AGENT_LABEL_PREFIX = "pc:agent/";
const UNAVAILABLE = new Set(["paused", "terminated", "pending_approval"]);

export function findAgentByName(agents: RoutableAgent[], name: string): RoutableAgent | null {
  const wanted = normalizeName(name);
  return agents.find((a) => a.id === name || normalizeName(a.urlKey) === wanted || normalizeName(a.name) === wanted) ?? null;
}

/**
 * Picks the agent for a card: label rules, `pc:agent/<name>` labels, list rules,
 * member rules, then the delivery agent, the legacy default agent, and the
 * triage agent as the last resort.
 */
export function resolveRoute(card: ExternalCard, config: TrelloConnectorConfig, agents: RoutableAgent[]): RoutingDecision {
  const warnings: string[] = [];
  const byId = new Map(agents.map((a) => [a.id, a]));
  const usable = (agentId: string, source: string): boolean => {
    const agent = byId.get(agentId);
    if (!agent) {
      warnings.push(`${source} targets missing agent ${agentId}`);
      return false;
    }
    if (UNAVAILABLE.has(agent.status)) {
      warnings.push(`${source} targets agent ${agent.name} in status ${agent.status}`);
      return false;
    }
    return true;
  };
  const decide = (agentId: string, ruleKind: RoutingRuleKind): RoutingDecision => ({ agentId, ruleKind, unresolved: false, warnings });
  const enabled = config.routingRules.filter((r) => r.enabled);

  for (const rule of enabled.filter((r) => r.kind === "label")) {
    if (card.labels.includes(normalizeName(rule.match)) && usable(rule.agentId, `label ${rule.match}`)) return decide(rule.agentId, "label");
  }
  for (const label of card.labels) {
    if (!label.startsWith(AGENT_LABEL_PREFIX)) continue;
    const agent = findAgentByName(agents, label.slice(AGENT_LABEL_PREFIX.length));
    if (agent && usable(agent.id, `label ${label}`)) return decide(agent.id, "label");
    if (!agent) warnings.push(`label ${label} names unknown agent`);
  }

  const listKeys = [normalizeName(card.listId), normalizeName(card.listName)];
  for (const rule of enabled.filter((r) => r.kind === "list")) {
    if (listKeys.includes(normalizeName(rule.match)) && usable(rule.agentId, `list ${rule.match}`)) return decide(rule.agentId, "list");
  }

  const memberKeys = card.members.flatMap((m) => [m.id, m.username ?? ""]).filter(Boolean).map(normalizeName);
  for (const rule of enabled.filter((r) => r.kind === "member")) {
    if (memberKeys.includes(normalizeName(rule.match)) && usable(rule.agentId, `member ${rule.match}`)) return decide(rule.agentId, "member");
  }

  if (config.deliveryAgent) {
    const agent = findAgentByName(agents, config.deliveryAgent);
    if (agent && usable(agent.id, "delivery agent")) return decide(agent.id, "default_route");
    if (!agent) warnings.push(`delivery agent "${config.deliveryAgent}" is not an agent of this company`);
  }
  if (config.defaultAgentId && usable(config.defaultAgentId, "default_route")) return decide(config.defaultAgentId, "default_route");

  if (config.triageAgentId && byId.has(config.triageAgentId)) {
    return { agentId: config.triageAgentId, ruleKind: "triage_fallback", unresolved: true, warnings };
  }
  warnings.push("triage agent is not configured or missing");
  return { agentId: null, ruleKind: "triage_fallback", unresolved: true, warnings };
}

/** The configured reviewer; skipped when missing, unavailable, or the assignee itself. */
export function resolveReviewer(config: TrelloConnectorConfig, agents: RoutableAgent[], assigneeAgentId: string | null): { agentId: string | null; warnings: string[] } {
  if (!config.reviewerAgent) return { agentId: null, warnings: [] };
  const agent = findAgentByName(agents, config.reviewerAgent);
  if (!agent) return { agentId: null, warnings: [`reviewer agent "${config.reviewerAgent}" is not an agent of this company`] };
  if (UNAVAILABLE.has(agent.status)) return { agentId: null, warnings: [`reviewer agent ${agent.name} is in status ${agent.status}`] };
  if (agent.id === assigneeAgentId) return { agentId: null, warnings: [] };
  return { agentId: agent.id, warnings: [] };
}

/** The delivery agent (else the legacy default agent) when it is available. */
export function resolveDeliveryAgent(config: TrelloConnectorConfig, agents: RoutableAgent[]): string | null {
  const available = (agent: RoutableAgent | null | undefined): agent is RoutableAgent => Boolean(agent) && !UNAVAILABLE.has(agent!.status);
  if (config.deliveryAgent) {
    const agent = findAgentByName(agents, config.deliveryAgent);
    if (available(agent)) return agent.id;
  }
  if (config.defaultAgentId) {
    const agent = agents.find((a) => a.id === config.defaultAgentId);
    if (available(agent)) return agent.id;
  }
  return null;
}

export function isAgentUnavailable(agents: RoutableAgent[], agentId: string | null | undefined): boolean {
  const agent = agents.find((a) => a.id === agentId);
  return !agent || UNAVAILABLE.has(agent.status);
}

/**
 * #287: configured routing targets that cannot take work (missing, paused,
 * terminated or pending approval), so the health panel names the dead target
 * instead of leaving the operator to read the database.
 */
export function unusableRoutingTargets(config: TrelloConnectorConfig, agents: RoutableAgent[]): string[] {
  const out: string[] = [];
  const check = (source: string, agent: RoutableAgent | null | undefined, ref: string): void => {
    if (!agent) out.push(`${source} targets missing agent ${ref}`);
    else if (UNAVAILABLE.has(agent.status)) out.push(`${source} targets agent ${agent.name} in status ${agent.status}`);
  };
  const byId = (id: string) => agents.find((a) => a.id === id);
  for (const rule of config.routingRules.filter((r) => r.enabled)) check(`${rule.kind} rule ${rule.match}`, byId(rule.agentId), rule.agentId);
  if (config.deliveryAgent) check("delivery agent", findAgentByName(agents, config.deliveryAgent), `"${config.deliveryAgent}"`);
  if (config.defaultAgentId) check("default agent", byId(config.defaultAgentId), config.defaultAgentId);
  if (config.triageAgentId) check("triage agent", byId(config.triageAgentId), config.triageAgentId);
  if (config.reviewerAgent) check("reviewer agent", findAgentByName(agents, config.reviewerAgent), `"${config.reviewerAgent}"`);
  return out;
}

/** #287: the `no routing target` error carries the reasons resolveRoute collected. */
export function noRouteMessage(cardKey: string, config: TrelloConnectorConfig, route: RoutingDecision): string {
  const reasons = [...route.warnings];
  if (!config.deliveryAgent && !config.defaultAgentId) reasons.push("configure routing.deliveryAgent");
  return `no routing target for ${cardKey}: ${reasons.join("; ")}`;
}
