import { databaseReviewPending, databaseStageView } from "./database-review.js";
import { createHash } from "node:crypto";
import { normalizeName, type GitHubConnectorConfig } from "./config.js";
import type { ExternalTask, RoutingRuleKind } from "./types.js";
import { DESIGN_RELEASE_ACCEPTED_LABEL, LEGACY_DESIGN_NOT_APPLICABLE_LABEL, designPolicyOf, designReleaseGateSatisfied } from "./design.js";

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
 * `state` rule exists, so adding the rule kind did not re-route every link.
 */
export function routingFingerprint(task: ExternalTask, withState = false): string {
  return hash(JSON.stringify({
    labels: [...task.labels].sort(),
    column: normalizeName(task.envelope.projectColumn ?? ""),
    assignee: task.assignees.map((a) => normalizeName(a.externalUserId)).sort(),
    ...(withState ? { state: issueStateKey(task) } : {}),
  }));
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
/**
 * A `repository` rule match against "owner/repo", case-insensitive. "*" is a
 * wildcard (ControleOnline, 2026-12-18): "ControleOnline/api-*" claims every
 * api- repository, new ones included, with no rule per repository.
 */
export function repositoryMatches(match: string, repository: string): boolean {
  const wanted = normalizeName(match);
  const actual = normalizeName(repository ?? "");
  if (!wanted || !actual) return false;
  if (!wanted.includes("*")) return wanted === actual;
  const pattern = wanted.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&")).join("[^/]*");
  return new RegExp(`^${pattern}$`).test(actual);
}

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
const MARKETING_ASSISTANT_ALIASES = ["marketing-assistant", "assistente-de-marketing", "assistente de marketing", "assistente-marketing", "assistente marketing"];
const LABEL_ALIASES: Record<string, string[]> = {
  "cmo": ["cmo"],
  "marketing-manager": ["marketing-manager", "gerente-de-marketing", "gerente de marketing", "gerente-marketing", "gerente marketing"],
  "marketing-analyst": ["marketing-analyst", "analista-de-marketing", "analista de marketing", "analista-marketing", "analista marketing"],
  "marketing": ["marketing-analyst", "analista-de-marketing", "analista de marketing", "analista-marketing", "analista marketing", "marketing"],
  // paperclip#283: agents-brain-community#384 renamed tutorial-assistant to
  // marketing-assistant (Assistente de Marketing); the legacy label still routes.
  "marketing-assistant": MARKETING_ASSISTANT_ALIASES,
  "tutorial-assistant": MARKETING_ASSISTANT_ALIASES,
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
  ruleKind: RoutingRuleKind = "agent_label",
): RoutingDecision | null {
  const agent = findAgentByName(agents, name);
  return agent && usable(agent.id, `design-first ${name}`) ? decide(agent.id, ruleKind) : null;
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
 * Every delivery gate accepted: design, developer, QA and Security. The design
 * gate is Design/UX's approval of the implemented screen (agent:design-ux:accepted)
 * or not-applicable; the accepted prototype alone no longer counts
 * (agents-brain-community#632/#647), so the plugin never hands a screen task to
 * DevOps for an RC that DevOps must refuse.
 */
/**
 * paperclip#348 (CON-1558): QA only accepts a delivered change, so
 * agent:qa:accepted proves the Developer delivered even when the
 * agent:developer:done label was not applied (combined QA + Security rounds,
 * bump issues shipped inside a block). DevOps completes the six tags on close.
 */
export function developerDelivered(labels: readonly string[]): boolean {
  return labels.includes("agent:developer:done") || labels.includes("agent:qa:accepted");
}

/** A reopened issue whose new round the Developer already delivered to a later stage (CON-1807). */
export function reopenedRoundDelivered(raw: readonly string[]): boolean {
  const labels = raw.map((l) => normalizeName(l));
  if (labels.includes("agent:developer") || !developerDelivered(labels)) return false;
  return labels.some((l) => /^agent:[^:]+$/.test(l) && l !== "agent:developer");
}

export function deliveryGatesReady(task: ExternalTask, config: GitHubConnectorConfig): boolean {
  const labels = task.labels.map((l) => normalizeName(l));
  const has = (l: string) => labels.includes(l);
  return !databaseReviewPending(labels) && designReleaseGateSatisfied(labels, designPolicyOf(config))
    && developerDelivered(labels) && has("agent:qa:accepted") && has("agent:security:accepted");
}

/**
 * QA and Security accepted a screen task that still waits for Design/UX to
 * approve the implemented screen (agents-brain-community#647): the next owner is
 * Design/UX, not DevOps. A rejection goes back to the Developer by its own label.
 */
export function designReleasePending(task: ExternalTask, config: GitHubConnectorConfig): boolean {
  const labels = task.labels.map((l) => normalizeName(l));
  const has = (l: string) => labels.includes(l);
  const policy = designPolicyOf(config);
  const rejected = has("agent:design-ux:rejected") || has("agent:design-ux:prototype-rejected")
    || has("agent:design:prototype-rejected") || has("agent:ux:prototype-rejected");
  const notApplicable = has(policy.label) || has(LEGACY_DESIGN_NOT_APPLICABLE_LABEL);
  // A Developer/QA/Security stage still in progress (a fix being revalidated
  // with stale accepted labels) keeps its owner.
  const earlierStage = has("agent:developer") || has("agent:qa") || has("agent:security");
  return !rejected && !notApplicable && !earlierStage && !databaseReviewPending(labels) && !has(DESIGN_RELEASE_ACCEPTED_LABEL)
    && developerDelivered(labels) && has("agent:qa:accepted") && has("agent:security:accepted");
}

/**
 * True while an open issue waits in a frozen RC (agents-brain-community#538):
 * an rc/* label, every delivery gate accepted and no stage label.
 */
export function releaseHold(task: ExternalTask, config: GitHubConnectorConfig, agents: RoutableAgent[]): boolean {
  if (issueStateKey(task) === "closed") return false;
  const labels = task.labels.map((l) => normalizeName(l));
  if (!labels.some((l) => l.startsWith("rc/"))) return false;
  if (!deliveryGatesReady(task, config)) return false;
  const prefix = config.agentLabelPrefix;
  if (prefix && labels.some((l) => {
    if (!l.startsWith(prefix)) return false;
    const name = l.slice(prefix.length);
    return Boolean(name) && !name.includes(":") && findAgentForLabelName(agents, name) !== null;
  })) return false;
  return true;
}

export function resolveRoute(
  source: ExternalTask,
  config: GitHubConnectorConfig,
  agents: RoutableAgent[],
  commandAgentName: string | null = null,
): RoutingDecision {
  const warnings: string[] = [];
  const stateRules = config.routingRules.filter((r) => r.enabled && r.kind === "state");
  const fingerprint = routingFingerprint(source, stateRules.length > 0);
  // paperclip#416: while a database review is due, QA, Security and DevOps
  // wait for the DBA, and the DBA waits for the Developer.
  const task: ExternalTask = { ...source, labels: databaseStageView(source.labels.map((l) => normalizeName(l))) };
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
  // The project_column rule configured for the open issue's current column
  // (Deploy HLG / Deploy = human authorization). Shared by the release hold
  // (paperclip#288) and the post-delivery repository branch (#570).
  const currentColumnRoute = (): RoutingDecision | null => {
    const column = normalizeName(task.envelope.projectColumn ?? "");
    if (!column || stateKey === "closed") return null;
    for (const rule of config.routingRules.filter((r) => r.enabled && r.kind === "project_column")) {
      if (normalizeName(rule.match) === column && usable(rule.agentId, `project_column ${rule.match}`)) return decide(rule.agentId, "project_column");
    }
    return null;
  };

  if (commandAgentName) {
    const agent = findAgentForLabelName(agents, commandAgentName);
    if (agent && usable(agent.id, "comment_command")) return decide(agent.id, "comment_command");
    if (!agent) warnings.push(`comment_command names unknown agent "${commandAgentName}"`);
  }

  // Release hold (agents-brain-community#538, paperclip#288): once DevOps
  // froze the RC it removes agent:devops, so the issue keeps only decision
  // labels plus rc/*. That is homologation, not new work: without this hold
  // the repository rule (api-* -> Developer) or the delivery gates called an
  // agent with nothing to do and the owner looped on empty runs. The hold
  // lasts until a stage label (agent:<role>) or a missing gate appears, or a
  // project-column rule configured for the current column (Deploy HLG) claims
  // the issue. A comment command, handled above, still wins.
  {
    if (releaseHold(source, config, agents)) {
      // A column rule (Deploy HLG -> DevOps) is an explicit human request and
      // claims the held issue, same precedence as agents-brain-community#570.
      const columnRoute = currentColumnRoute();
      if (columnRoute) return columnRoute;
      const devops = findAgentByName(agents, "devops");
      const owner = devops && !UNAVAILABLE.has(devops.status) ? devops.id : null;
      return { agentId: owner, ruleKind: "release_hold", unresolved: false, warnings, fingerprint };
    }
  }

  // Delivery gates (#272): when every applicable gate is accepted
  // (design prototype-accepted or design-nao-aplicavel, developer:done,
  // qa:accepted, security:accepted) the next owner is DevOps, who builds
  // the frozen RC, promotes staging and only then moves the task to the
  // human In Review column. The plugin synthesises this hand-off from the
  // decision labels themselves: it must not depend on Security remembering
  // to add agent:devops, nor fall back to the repository/default agent
  // (api-* -> Developer) when DevOps removed its stage label before moving
  // the column. It never skips DevOps straight to In Review, never touches
  // human columns (Backlog/Blocked/In Review/Deploy/Done), never re-calls
  // DevOps after agent:devops:done, and a SysAdmin/CTO stage still wins
  // (worker priority SysAdmin > CTO > DevOps).
  {
    const labels = task.labels.map((l) => normalizeName(l));
    const has = (l: string) => labels.includes(l);
    const column = normalizeName(task.envelope.projectColumn ?? "");
    const humanColumn = ["backlog", "blocked", "in review", "deploy", "deploy hlg", "done"].includes(column);
    const gatesReady = deliveryGatesReady(source, config);
    const higherStage = has("agent:sysadmin") || has("agent:cto");
    if (gatesReady && !humanColumn && !higherStage && !has("agent:devops:done") && issueStateKey(task) !== "closed") {
      const r = routeNamed(agents, "devops", usable, decide, "delivery_gates");
      if (r) return r;
    }
    // agents-brain-community#647: QA + Security accepted a screen task without
    // agent:design-ux:accepted. Even if Security applied agent:devops, DevOps
    // would refuse the RC (#632), so Design/UX reviews the implemented screen
    // first. Its approval completes the gates and the block above hands the
    // task to DevOps on the next sync, with no extra label needed.
    if (!gatesReady && designReleasePending(source, config) && !humanColumn && !higherStage
      && !has("agent:devops:done") && issueStateKey(task) !== "closed") {
      const designUx = designUxAgent(agents);
      if (designUx && usable(designUx.id, "design-ux release acceptance")) return decide(designUx.id, "agent_label");
    }
  }

  // Repository rules (#168): an issue of a repository owned by one agent (for
  // example governance and internal tools owned by the CTO) goes to that agent
  // before labels, columns and design-first. Only the exclusive (incident)
  // agent's own label still wins, so an outage filed there reaches it.
  // #224: the repository rule picks only the first owner. Once the issue
  // carries a stage label (`agent:<role>` with no suffix, such as agent:qa
  // after the owner's delivery), the delivery pipeline routes it to that
  // stage's agent, skipping design-first: the work is already past it.
  const repository = normalizeName(task.envelope.repository ?? "");
  const repositoryRules = repository
    ? config.routingRules
      .filter((r) => r.enabled && r.kind === "repository" && repositoryMatches(r.match, repository))
      // An exact repository rule beats a wildcard one.
      .sort((a, b) => Number(a.match.includes("*")) - Number(b.match.includes("*")))
    : [];
  if (repositoryRules.length > 0) {
    const exclusive = config.admission.exclusiveAgent ? findAgentByName(agents, config.admission.exclusiveAgent) : null;
    const prefix = config.agentLabelPrefix;
    const incident = exclusive !== null && Boolean(prefix) && task.labels.some((label) => {
      if (!label.startsWith(prefix)) return false;
      const named = findAgentForLabelName(agents, label.slice(prefix.length).split(":")[0] ?? "");
      return named?.id === exclusive.id;
    });
    if (!incident) {
      if (prefix) {
        for (const label of task.labels) {
          if (!label.startsWith(prefix)) continue;
          const name = label.slice(prefix.length);
          if (!name || name.includes(":")) continue;
          const stage = findAgentForLabelName(agents, name);
          // agents-brain-community#668 / CON-1689: in a repository owned by
          // another agent (governance and internal software -> CTO), the
          // repository owner plays the Developer role. The Developer stage
          // label (QA puts agent:developer back on rejection) returns the
          // task to that owner, never to the product Developer agent.
          if (stage && normalizeName(name) === "developer") {
            const owner = repositoryRules.find((r) => usable(r.agentId, `repository ${r.match} (developer stage)`));
            if (owner && owner.agentId !== stage.id) return decide(owner.agentId, "repository");
          }
          if (stage && usable(stage.id, `stage label ${label}`)) return decide(stage.id, "agent_label");
        }
      }
      // agents-brain-community#570: the repository rule picks the first owner
      // only. Past delivery, with no stage label (DevOps removes agent:devops
      // when it moves the card to In Review), the release columns belong to
      // DevOps: a configured project_column rule (Deploy HLG / Deploy, the
      // human authorization) wins over the repository owner. Otherwise the
      // owner (CTO) picks the task up again and its hand-on moves the card
      // out of Deploy, undoing the human authorization (paperclip#233).
      // In Review stays a human column here (#272); DevOps keeps its stage
      // label there until production instead.
      const columnRoute = currentColumnRoute();
      if (columnRoute) return columnRoute;
      for (const rule of repositoryRules) {
        if (usable(rule.agentId, `repository ${rule.match}`)) return decide(rule.agentId, "repository");
      }
    }
  }

  // Design-first (2026-12-11, single Design/UX agent since agents-mcp#355):
  // new work starts at Design/UX; Developer only after
  // agent:design-ux:prototype-accepted (one interactive artifact, mobile +
  // desktop). Legacy agent:design* / agent:ux* labels map to Design/UX.
  {
    const labels = task.labels.map((l) => normalizeName(l));
    const has = (l: string) => labels.includes(l);
    const designUx = designUxAgent(agents);
    const routeDesignUx = () => designUx && usable(designUx.id, "design-first design-ux") ? decide(designUx.id, "agent_label") : null;
    const prototypeRejected = has("agent:design-ux:prototype-rejected")
      || has("agent:design:prototype-rejected") || has("agent:ux:prototype-rejected");
    // #268: agent:design-ux:design-nao-aplicavel (a task without UI, labelled by
    // the plugin on admission) satisfies the gate like an accepted prototype.
    const notApplicable = has(designPolicyOf(config).label);
    const prototypeOk = !prototypeRejected && (notApplicable || has("agent:design-ux:prototype-accepted")
      || (has("agent:design:prototype-accepted") && has("agent:ux:prototype-accepted")));
    if (prototypeRejected) { const r = routeDesignUx(); if (r) return r; }
    const explicitOther = labels.some((l) => /^agent:(dba|qa|security|sysadmin|devops|marketing|marketing-manager|marketing-analyst|marketing-assistant|tutorial-assistant|cmo|design-ux|design|ux)(:|$)/.test(l) && !l.includes("prototype"));
    if (!prototypeOk && !explicitOther) { const r = routeDesignUx(); if (r) return r; }
    if (prototypeOk && has("agent:developer")) { const r = routeNamed(agents, "developer", usable, decide); if (r) return r; }
  }

  const enabled = config.routingRules.filter((r) => r.enabled);
  // A reopened issue goes back to its fixer, whatever label or column it still
  // carries; only a comment command overrides it.
  // CON-1807 (ui-ppc#144 / CON-1610): only until the Developer delivers the
  // reopened round again. Delivered (developer:done or qa:accepted) with a
  // stage label other than agent:developer is the next stage's work, so the
  // stage label routes it (the board machine says QA, and #686 hands an
  // ownerless Working task to that agent).
  for (const rule of stateRules) {
    if (stateKey === "reopened" && !reopenedRoundDelivered(task.labels) && normalizeName(rule.match) === "reopened" && usable(rule.agentId, `state ${rule.match}`)) return decide(rule.agentId, "state");
  }
  for (const rule of enabled.filter((r) => r.kind === "label")) {
    if (task.labels.includes(normalizeName(rule.match)) && usable(rule.agentId, `label ${rule.match}`)) return decide(rule.agentId, "label");
  }
  if (config.agentLabelPrefix) {
    for (const label of task.labels) {
      if (!label.startsWith(config.agentLabelPrefix)) continue;
      const name = label.slice(config.agentLabelPrefix.length);
      // A decision label (agent:<role>:<state>) never routes (#268: not-applicable).
      if (label === designPolicyOf(config).label) continue;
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
