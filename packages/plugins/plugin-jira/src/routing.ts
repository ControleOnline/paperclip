import { createHash } from "node:crypto";
import { normalizeName, type JiraConnectorConfig } from "./config.js";
import type { ExternalTask, RoutingRuleKind } from "./types.js";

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
  fingerprint: string;
}

export interface CommentCommand {
  verb: "assign" | "status" | "pause" | "resume";
  args: string;
}

export const COMMAND_VERBS = ["assign", "status", "pause", "resume"] as const;

const UNAVAILABLE = new Set(["paused", "terminated", "pending_approval"]);

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function routingFingerprint(task: ExternalTask): string {
  return hash(JSON.stringify({
    labels: [...task.labels].sort(),
    state: normalizeName(task.state.name),
    stateId: task.envelope.statusId,
    assignee: task.assignees.map((a) => a.externalUserId).sort(),
    custom: task.envelope.customFields,
  }));
}

function fieldValues(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string" || typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(fieldValues);
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    return [o.value, o.name, o.displayName, o.accountId].flatMap(fieldValues);
  }
  return [];
}

export function findAgentByName(agents: RoutableAgent[], name: string): RoutableAgent | null {
  const wanted = normalizeName(name);
  return agents.find((a) => a.id === name || normalizeName(a.urlKey) === wanted || normalizeName(a.name) === wanted) ?? null;
}

export function parseCommand(body: string): CommentCommand | null {
  for (const line of body.split("\n")) {
    const match = /^\s*\/paperclip\s+([a-z]+)\b(.*)$/i.exec(line);
    if (!match) continue;
    const verb = (match[1] ?? "").toLowerCase();
    if ((COMMAND_VERBS as readonly string[]).includes(verb)) {
      return { verb: verb as CommentCommand["verb"], args: (match[2] ?? "").trim().replace(/​/g, "") };
    }
    return null;
  }
  return null;
}

export function resolveRoute(
  task: ExternalTask,
  config: JiraConnectorConfig,
  agents: RoutableAgent[],
  commandAgentName: string | null = null,
): RoutingDecision {
  const warnings: string[] = [];
  const fingerprint = routingFingerprint(task);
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
  const decide = (agentId: string, ruleKind: RoutingRuleKind): RoutingDecision => ({ agentId, ruleKind, unresolved: false, warnings, fingerprint });

  if (commandAgentName) {
    const agent = findAgentByName(agents, commandAgentName);
    if (agent && usable(agent.id, "comment_command")) return decide(agent.id, "comment_command");
    if (!agent) warnings.push(`comment_command names unknown agent "${commandAgentName}"`);
  }

  const enabled = config.routingRules.filter((r) => r.enabled);
  for (const rule of enabled.filter((r) => r.kind === "custom_field")) {
    const values = fieldValues(task.envelope.customFields[rule.field ?? ""]).map(normalizeName);
    if (values.includes(normalizeName(rule.match)) && usable(rule.agentId, `custom_field ${rule.field}`)) return decide(rule.agentId, "custom_field");
  }

  for (const rule of enabled.filter((r) => r.kind === "label")) {
    if (task.labels.includes(normalizeName(rule.match)) && usable(rule.agentId, `label ${rule.match}`)) return decide(rule.agentId, "label");
  }
  for (const label of task.labels) {
    const match = /^pc:agent\/(.+)$/.exec(label);
    if (!match) continue;
    const agent = findAgentByName(agents, match[1] ?? "");
    if (agent && usable(agent.id, `label ${label}`)) return decide(agent.id, "label");
    if (!agent) warnings.push(`label ${label} names unknown agent`);
  }

  const stateKeys = [normalizeName(task.state.name), normalizeName(task.envelope.statusId ?? "")];
  for (const rule of enabled.filter((r) => r.kind === "state_lane")) {
    if (stateKeys.includes(normalizeName(rule.match)) && usable(rule.agentId, `state_lane ${rule.match}`)) return decide(rule.agentId, "state_lane");
  }

  const assigneeIds = task.assignees.map((a) => a.externalUserId);
  for (const rule of enabled.filter((r) => r.kind === "user_mapping")) {
    if (assigneeIds.includes(rule.match) && usable(rule.agentId, `user_mapping ${rule.match}`)) return decide(rule.agentId, "user_mapping");
  }

  if (config.deliveryAgent) {
    const agent = findAgentByName(agents, config.deliveryAgent);
    if (agent && usable(agent.id, "delivery agent")) return decide(agent.id, "default_route");
    if (!agent) warnings.push(`delivery agent "${config.deliveryAgent}" is not an agent of this company`);
  }

  if (config.defaultAgentId && usable(config.defaultAgentId, "default_route")) return decide(config.defaultAgentId, "default_route");

  // The triage agent gets the same availability check as every other target:
  // a terminated or paused triage agent would leave the task with an assignee
  // that can never run it (paperclip#35).
  if (config.triageAgentId && usable(config.triageAgentId, "triage agent")) {
    return { agentId: config.triageAgentId, ruleKind: "triage_fallback", unresolved: true, warnings, fingerprint };
  }
  if (!config.triageAgentId) warnings.push("triage agent is not configured");
  return { agentId: null, ruleKind: "triage_fallback", unresolved: true, warnings, fingerprint };
}

export interface ReviewerDecision {
  agentId: string | null;
  warnings: string[];
}

/**
 * The configured reviewer of imported tasks. It never executes the task: the
 * importer hands it to the host as the issue's review stage. A reviewer that is
 * missing, unavailable, or the assignee itself is skipped with a warning.
 */
export function resolveReviewer(config: JiraConnectorConfig, agents: RoutableAgent[], assigneeAgentId: string | null): ReviewerDecision {
  if (!config.reviewerAgent) return { agentId: null, warnings: [] };
  const agent = findAgentByName(agents, config.reviewerAgent);
  if (!agent) return { agentId: null, warnings: [`reviewer agent "${config.reviewerAgent}" is not an agent of this company`] };
  if (UNAVAILABLE.has(agent.status)) return { agentId: null, warnings: [`reviewer agent ${agent.name} is in status ${agent.status}`] };
  if (agent.id === assigneeAgentId) return { agentId: null, warnings: [] };
  return { agentId: agent.id, warnings: [] };
}

/**
 * The agent that receives imported tasks no rule routes elsewhere: the
 * configured delivery agent, else the legacy default agent ID. Null when
 * neither names an available agent (the triage fallback then applies).
 */
export function resolveDeliveryAgent(config: JiraConnectorConfig, agents: RoutableAgent[]): string | null {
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

/**
 * Lists every agent the connector settings reference (delivery, reviewer,
 * default, triage, and enabled rules) that is not an available agent of this
 * company. The engine reports these as connector health warnings on each sync
 * and on every settings save, so an agent terminated or paused after it was
 * configured shows up in the panel instead of silently stranding tasks
 * (paperclip#35).
 */
export function auditAgentRefs(config: JiraConnectorConfig, agents: RoutableAgent[]): string[] {
  const warnings: string[] = [];
  const check = (agent: RoutableAgent | null | undefined, ref: string, source: string): void => {
    if (!agent) warnings.push(`${source} references ${ref}, which is not an agent of this company`);
    else if (UNAVAILABLE.has(agent.status)) warnings.push(`${source} references agent ${agent.name} in status ${agent.status}`);
  };
  const byId = (id: string) => agents.find((a) => a.id === id);
  if (config.deliveryAgent) check(findAgentByName(agents, config.deliveryAgent), `"${config.deliveryAgent}"`, "routing.deliveryAgent");
  if (config.reviewerAgent) check(findAgentByName(agents, config.reviewerAgent), `"${config.reviewerAgent}"`, "routing.reviewerAgent");
  if (config.defaultAgentId) check(byId(config.defaultAgentId), config.defaultAgentId, "routing.defaultAgentId");
  if (config.triageAgentId) check(byId(config.triageAgentId), config.triageAgentId, "routing.triageAgentId");
  for (const rule of config.routingRules) {
    if (rule.enabled) check(byId(rule.agentId), rule.agentId, `routing rule ${rule.kind} "${rule.match}"`);
  }
  return warnings;
}
