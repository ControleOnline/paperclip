import { createHash } from "node:crypto";
import { normalizeName, type GitHubConnectorConfig } from "./config.js";
import type { ExternalTask, RoutingRuleKind } from "./types.js";

export interface RoutableAgent {
  id: string;
  name: string;
  urlKey: string;
  role?: string | null;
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

/** The issue state a `state` rule matches: open, closed or reopened (#69). */
export function issueStateKey(task: ExternalTask): "open" | "closed" | "reopened" {
  if (task.envelope.issueState === "closed") return "closed";
  return task.envelope.stateReason === "reopened" ? "reopened" : "open";
}

/**
 * Re-routing runs when this changes. The issue state counts only while a
 * `state` rule exists, and the repository only while a `repository` rule
 * exists, so adding either rule kind re-routes the existing links once (and
 * removing it re-routes them back) without churn when neither is configured.
 */
export function routingFingerprint(task: ExternalTask, withState = false, withRepository = false): string {
  return hash(JSON.stringify({
    labels: [...task.labels].sort(),
    column: normalizeName(task.envelope.projectColumn ?? ""),
    assignee: task.assignees.map((a) => normalizeName(a.externalUserId)).sort(),
    ...(withState ? { state: issueStateKey(task) } : {}),
    ...(withRepository ? { repository: normalizeName(task.envelope.repository ?? "") } : {}),
  }));
}

/**
 * A `repository` rule match: "owner/repo" matches that repository exactly,
 * a bare "repo" matches the repository name under any owner. Both forms are
 * case-insensitive, against the task envelope repository ("owner/repo").
 */
export function repositoryMatches(match: string, repository: string): boolean {
  const wanted = normalizeName(match);
  const actual = normalizeName(repository ?? "");
  if (!wanted || !actual) return false;
  return wanted.includes("/") ? wanted === actual : wanted === actual.split("/").pop();
}

export function findAgentByName(agents: RoutableAgent[], name: string): RoutableAgent | null {
  const wanted = normalizeName(name.replace(/^@/, "").replace(/​/g, ""));
  return agents.find((a) => a.id === wanted || normalizeName(a.urlKey) === wanted || normalizeName(a.name) === wanted)
    ?? agents.find((a) => a.role && normalizeName(a.role) === wanted)
    ?? null;
}

/** Old Design and UX agent names, routed to the single Design/UX agent (agents-mcp#355). */
const LEGACY_DESIGN_UX = new Set(["design", "ux"]);

/** The single Design/UX agent: urlKey design-ux, or name Design/UX / Design-UX. */
export function designUxAgent(agents: RoutableAgent[]): RoutableAgent | null {
  const live = agents.filter((a) => !UNAVAILABLE.has(a.status));
  for (const pool of [live, agents]) {
    for (const key of ["design-ux", "design/ux", "designux", "design ux"]) {
      const hit = pool.find((a) => normalizeName(a.urlKey) === key || normalizeName(a.name) === key);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Marketing hierarchy (agents-mcp#356): CEO -> CMO -> Gerente de Marketing ->
 * Analista de Marketing. Label names (and the legacy agent:marketing, now the
 * analyst) resolve to the Paperclip agent names in Portuguese.
 */
const LABEL_ALIASES: Record<string, string[]> = {
  "cmo": ["cmo"],
  "marketing-manager": ["marketing-manager", "gerente-de-marketing", "gerente de marketing", "gerente-marketing", "gerente marketing"],
  "marketing-analyst": ["marketing-analyst", "analista-de-marketing", "analista de marketing", "analista-marketing", "analista marketing"],
  "marketing": ["marketing-analyst", "analista-de-marketing", "analista de marketing", "analista-marketing", "analista marketing", "marketing"],
};

/** The agent a label/command name points to, honouring Design/UX and marketing aliases. */
export function findAgentForLabelName(agents: RoutableAgent[], name: string): RoutableAgent | null {
  const wanted = normalizeName(name.replace(/^@/, ""));
  if (LEGACY_DESIGN_UX.has(wanted)) return designUxAgent(agents) ?? findAgentByName(agents, name);
  const aliases = LABEL_ALIASES[wanted];
  if (aliases) {
    const live = agents.filter((a) => !UNAVAILABLE.has(a.status));
    for (const pool of [live, agents]) {
      for (const key of aliases) {
        const hit = pool.find((a) => normalizeName(a.urlKey) === key || normalizeName(a.name) === key);
        if (hit) return hit;
      }
    }
  }
  return findAgentByName(agents, name);
}

function routeNamed(
  agents: RoutableAgent[],
  name: string,
  usable: (agentId: string, source: string) => boolean,
  decide: (agentId: string, ruleKind: RoutingRuleKind) => RoutingDecision,
): RoutingDecision | null {
  const agent = findAgentByName(agents, name);
  return agent && usable(agent.id, `design-first ${name}`) ? decide(agent.id, "agent_label") : null;
}

export function parseCommand(body: string): CommentCommand | null {
  for (const line of body.split("\n")) {
    const match = /^\s*\/paperclip\s+([a-z]+)\b(.*)$/i.exec(line);
    if (!match) continue;
    const verb = (match[1] ?? "").toLowerCase();
    if ((COMMAND_VERBS as readonly string[]).includes(verb)) {
      return { verb: verb as CommentCommand["verb"], args: (match[2] ?? "").replace(/​/g, "").trim() };
    }
    return null;
  }
  return null;
}

/**
 * Explicit stage labels (agent:<stage>) are hand-offs of the flow: they win
 * over a repository rule, so QA/Security/DevOps/... still receive a task of a
 * repository that otherwise belongs to another agent. agent:developer is not
 * a stage here: it is the delivery default the design-first flow releases.
 */
const STAGE_AGENTS = new Set([
  "qa", "security", "sysadmin", "devops",
  "design-ux", "design", "ux",
  "marketing", "marketing-manager", "marketing-analyst", "cmo",
  "cto", "ceo", "manager",
]);

export function resolveRoute(
  task: ExternalTask,
  config: GitHubConnectorConfig,
  agents: RoutableAgent[],
  commandAgentName: string | null = null,
): RoutingDecision {
  const warnings: string[] = [];
  const enabled = config.routingRules.filter((r) => r.enabled);
  const stateRules = enabled.filter((r) => r.kind === "state");
  const repositoryRules = enabled.filter((r) => r.kind === "repository");
  const fingerprint = routingFingerprint(task, stateRules.length > 0, repositoryRules.length > 0);
  const stateKey = issueStateKey(task);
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

  // Precedence (2026-12-12): comment command > explicit stage label >
  // repository rule > design-first > the other rules > delivery agent.
  // The delivery agent (Developer) is only the final fallback: work no rule
  // claims still starts at Design/UX, it does not go straight to Developer.
  if (commandAgentName) {
    const agent = findAgentForLabelName(agents, commandAgentName);
    if (agent && usable(agent.id, "comment_command")) return decide(agent.id, "comment_command");
    if (!agent) warnings.push(`comment_command names unknown agent "${commandAgentName}"`);
  }

  const labels = task.labels.map((l) => normalizeName(l));
  const has = (l: string) => labels.includes(l);
  const prefix = config.agentLabelPrefix || "agent:";
  const designUx = designUxAgent(agents);
  // A paused Design/UX still owns its queue (ControleOnline, 2026-12-12):
  // design-first work is assigned to it and waits there instead of falling
  // through to the Developer. The host refuses wakeups for a paused agent,
  // so assignment alone never starts a run. Terminated stays unavailable.
  const designUxUsable = designUx !== null && designUx.status !== "terminated" && designUx.status !== "pending_approval";
  const routeDesignUx = () => designUx && designUxUsable ? decide(designUx.id, "agent_label") : null;
  // Design-first (2026-12-11, single Design/UX agent since agents-mcp#355):
  // new work starts at Design/UX; Developer only after
  // agent:design-ux:prototype-accepted (one interactive artifact, mobile +
  // desktop). Legacy agent:design* / agent:ux* labels map to Design/UX.
  const prototypeRejected = has("agent:design-ux:prototype-rejected")
    || has("agent:design:prototype-rejected") || has("agent:ux:prototype-rejected");
  const prototypeOk = !prototypeRejected && (has("agent:design-ux:prototype-accepted")
    || (has("agent:design:prototype-accepted") && has("agent:ux:prototype-accepted")));

  // Explicit stage labels, hand-offs included. Only the bare agent:<stage>
  // assigns: a suffixed label is a verdict (agent:design-ux:rejected goes
  // back to the Developer, agent:qa:approved waits for the next stage), but
  // it still counts as explicit work, so design-first does not claim it. A
  // rejected prototype is the Design/UX stage asking for another round; an
  // accepted one is not a stage (it releases the Developer below, after the
  // repository rule).
  let explicitStage = false;
  if (prototypeRejected) {
    explicitStage = true;
    const r = routeDesignUx();
    if (r) return r;
  }
  for (const label of labels) {
    if (!label.startsWith(prefix)) continue;
    const [name, ...suffix] = label.slice(prefix.length).split(":");
    if (!name || !STAGE_AGENTS.has(name) || suffix.includes("prototype-accepted") || suffix.includes("prototype-rejected")) continue;
    explicitStage = true;
    if (suffix.length > 0) continue;
    const agent = findAgentForLabelName(agents, name);
    if (agent && designUx && agent.id === designUx.id && designUxUsable) return decide(agent.id, "agent_label");
    if (agent && usable(agent.id, `label ${label}`)) return decide(agent.id, "agent_label");
    if (!agent) warnings.push(`label ${label} names unknown agent`);
  }

  // Repository rules: a repository belongs to one agent (e.g.
  // ControleOnline/agents-mcp -> CTO, who executes the governance work
  // instead of Design/UX/Developer). It decides who, not when: the column
  // and labels still decide when a task opens.
  for (const rule of repositoryRules) {
    if (repositoryMatches(rule.match, task.envelope.repository) && usable(rule.agentId, `repository ${rule.match}`)) {
      return decide(rule.agentId, "repository");
    }
  }

  if (prototypeOk && has("agent:developer")) {
    const r = routeNamed(agents, "developer", usable, decide);
    if (r) return r;
  }
  if (!prototypeOk && !explicitStage) {
    const r = routeDesignUx();
    if (r) return r;
  }

  // A reopened issue goes back to its fixer, whatever label rule or column
  // it still carries; a comment command, a stage label, a repository rule
  // and the design-first flow above still win over it.
  for (const rule of stateRules) {
    if (stateKey === "reopened" && normalizeName(rule.match) === "reopened" && usable(rule.agentId, `state ${rule.match}`)) return decide(rule.agentId, "state");
  }
  for (const rule of enabled.filter((r) => r.kind === "label")) {
    if (task.labels.includes(normalizeName(rule.match)) && usable(rule.agentId, `label ${rule.match}`)) return decide(rule.agentId, "label");
  }
  if (config.agentLabelPrefix) {
    for (const label of task.labels) {
      if (!label.startsWith(config.agentLabelPrefix)) continue;
      const name = label.slice(config.agentLabelPrefix.length);
      const agent = name ? findAgentForLabelName(agents, name) : null;
      if (agent && usable(agent.id, `label ${label}`)) return decide(agent.id, "agent_label");
      if (!agent) warnings.push(`label ${label} names unknown agent`);
    }
  }

  const column = normalizeName(task.envelope.projectColumn ?? "");
  if (column) {
    for (const rule of enabled.filter((r) => r.kind === "project_column")) {
      if (normalizeName(rule.match) === column && usable(rule.agentId, `project_column ${rule.match}`)) return decide(rule.agentId, "project_column");
    }
  }

  // A reopened issue is still open.
  const stateKeys = stateKey === "reopened" ? ["open"] : [stateKey];
  for (const rule of stateRules) {
    if (stateKeys.includes(normalizeName(rule.match)) && usable(rule.agentId, `state ${rule.match}`)) return decide(rule.agentId, "state");
  }

  const assignees = task.assignees.map((a) => normalizeName(a.externalUserId));
  for (const rule of enabled.filter((r) => r.kind === "user_mapping")) {
    if (assignees.includes(normalizeName(rule.match)) && usable(rule.agentId, `user_mapping ${rule.match}`)) return decide(rule.agentId, "user_mapping");
  }

  if (config.deliveryAgent) {
    const agent = findAgentByName(agents, config.deliveryAgent);
    if (agent && usable(agent.id, "delivery agent")) return decide(agent.id, "default_route");
    if (!agent) warnings.push(`delivery agent "${config.deliveryAgent}" is not an agent of this company`);
  }

  if (config.defaultAgentId && usable(config.defaultAgentId, "default_route")) return decide(config.defaultAgentId, "default_route");

  if (config.triageAgentId && byId.has(config.triageAgentId)) {
    return { agentId: config.triageAgentId, ruleKind: "triage_fallback", unresolved: true, warnings, fingerprint };
  }
  warnings.push("triage agent is not configured or missing");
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
export function resolveReviewer(config: GitHubConnectorConfig, agents: RoutableAgent[], assigneeAgentId: string | null): ReviewerDecision {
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
/** True when the agent is missing or cannot take work (paused, terminated, pending approval). */
export function isAgentUnavailable(agents: RoutableAgent[], agentId: string | null | undefined): boolean {
  const agent = agentId ? agents.find((a) => a.id === agentId) : undefined;
  return !agent || UNAVAILABLE.has(agent.status);
}

export function resolveDeliveryAgent(config: GitHubConnectorConfig, agents: RoutableAgent[]): string | null {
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
