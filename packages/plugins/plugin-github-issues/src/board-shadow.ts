import type { Issue } from "@paperclipai/plugin-sdk";
import {
  boardConfig,
  checkInvariants,
  decideBoard,
  diffOutcome,
  DEFAULT_PUBLICATION,
  roleKey,
  type BoardConfig,
  type BoardItem,
  type BoardState,
  type BoardTask,
  type RuleId,
  type TaskStatus,
} from "./board-machine.js";
import { DEFAULT_STALL_MINUTES, normalizeName, type GitHubConnectorConfig } from "./config.js";
import { designPolicyOf } from "./design.js";
import { assignedHumans } from "./human-ownership.js";
import { findAgentByName, findAgentForLabelName, type RoutableAgent } from "./routing.js";
import type { ExternalTask, TaskLink } from "./types.js";

/**
 * paperclip#348 shadow mode: maps what one sync pass read (project items,
 * links, Paperclip tasks, agents, config) into the pure BoardState, runs
 * decideBoard() on it and compares the result with what the plugin actually
 * did in that pass. Read-only: nothing here writes anywhere.
 */

const KNOWN_ROLES = ["sysadmin", "cto", "devops", "developer", "dba", "qa", "security", "design-ux", "cmo", "marketing-manager", "marketing-analyst", "marketing-assistant"];

/** Agent id -> role key, resolved the way stage labels resolve agents. */
export function agentRoles(agents: RoutableAgent[]): Map<string, string> {
  const roles = new Map<string, string>();
  for (const role of KNOWN_ROLES) {
    const agent = findAgentForLabelName(agents, role);
    if (agent && !roles.has(agent.id)) roles.set(agent.id, role);
  }
  for (const agent of agents) if (!roles.has(agent.id)) roles.set(agent.id, roleKey(agent.urlKey || agent.name));
  return roles;
}

/** The connector's effective config as the machine's BoardConfig. */
export function boardConfigFromConnector(config: GitHubConnectorConfig, agents: RoutableAgent[], roles = agentRoles(agents)): BoardConfig {
  const exclusive = config.admission.exclusiveAgent ? findAgentByName(agents, config.admission.exclusiveAgent) : null;
  const delivery = config.deliveryAgent ? findAgentByName(agents, config.deliveryAgent) : null;
  return boardConfig({
    maxWorking: config.admission.maxWorking ?? Number.POSITIVE_INFINITY,
    outsideCeilingRoles: [...new Set(["sysadmin", ...(exclusive ? [roles.get(exclusive.id) ?? "sysadmin"] : [])])],
    // paperclip#451: configured lane (agent names resolve to their role); empty = default.
    ...((config.admission.priorityLane ?? []).length > 0
      ? { priorityLane: config.admission.priorityLane.map((name) => { const agent = findAgentByName(agents, name); return (agent && roles.get(agent.id)) ?? roleKey(name); }) }
      : {}),
    governanceRepositories: config.backlogPromotion.firstRepositories,
    repositoryOwners: config.routingRules
      .filter((r) => r.enabled && r.kind === "repository")
      .map((r) => ({ match: r.match, role: roles.get(r.agentId) ?? r.agentId })),
    defaultRole: (delivery && roles.get(delivery.id)) ?? "developer",
    publication: config.boardMachine?.publication ?? DEFAULT_PUBLICATION,
    backlogPromotion: { enabled: config.backlogPromotion.enabled },
    design: designPolicyOf(config),
    stallMinutes: config.stallMinutes ?? DEFAULT_STALL_MINUTES,
  });
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** agents-brain-community#678: the host flags a task whose execution a recovery action holds. */
export function isExecutionHeld(issue: Issue): boolean {
  return Boolean((issue as { executionHeld?: boolean }).executionHeld);
}

export function boardTask(issue: Issue, roles: Map<string, string>, lastActivityAt?: string | null): BoardTask {
  const monitor = (issue as { monitorNextCheckAt?: Date | string | null }).monitorNextCheckAt;
  return {
    ...(lastActivityAt ? { lastActivityAt } : {}),
    id: issue.id,
    status: issue.status as TaskStatus,
    assigneeRole: issue.assigneeAgentId ? roles.get(issue.assigneeAgentId) ?? issue.assigneeAgentId : null,
    humanOwned: Boolean(issue.assigneeUserId),
    activeRun: Boolean(issue.executionRunId || issue.checkoutRunId),
    monitorAt: iso(monitor),
    held: isExecutionHeld(issue),
  };
}

/**
 * People who own the card: GitHub human assignees, minus those already there
 * when the orchestrator itself moved the card (#190 hand-on snapshot), so the
 * plugin's own hand-on is not read as a person taking the task.
 */
export function cardHumans(config: GitHubConnectorConfig, task: ExternalTask, link: TaskLink | null): string[] {
  const humans = assignedHumans(config, task);
  const snapshot = link?.agentHandOn;
  if (!snapshot) return humans;
  const known = new Set(snapshot.humans.map(normalizeName));
  return humans.filter((h) => !known.has(normalizeName(h)));
}

export interface ShadowRead {
  now: string;
  config: GitHubConnectorConfig;
  tasks: ExternalTask[];
  links: Map<string, TaskLink>;
  issues: Map<string, Issue>;
  roles: Map<string, string>;
  /**
   * After the pass: the column moves the plugin issued in this pass (key
   * "owner/repo#n", normalized), which GitHub may not echo yet. Only these
   * override the read column: a link's expectedExternalState can outlive its
   * move (never cleared when the echo was already the base column), and
   * reading it made the log report cards in columns they had left days ago.
   */
  pendingMoves?: ReadonlyMap<string, string>;
  /** paperclip#362: issue id -> ISO time of its last real activity (activity clock). */
  activity?: ReadonlyMap<string, string>;
}

export function boardStateFromRead(read: ShadowRead): BoardState {
  const items: BoardItem[] = read.tasks.map((task) => {
    const link = read.links.get(task.externalId) ?? null;
    const issue = link ? read.issues.get(link.issueId) ?? null : null;
    let column = task.envelope.projectColumn ? normalizeName(task.envelope.projectColumn) : null;
    const moved = read.pendingMoves?.get(normalizeName(`${task.envelope.repository}#${task.envelope.number}`));
    if (moved && moved !== "closed") column = moved;
    return {
      repository: task.envelope.repository,
      number: task.envelope.number,
      title: task.title,
      state: task.envelope.issueState,
      column,
      // A card missing from the read is unknown, never proof it left the board.
      inProject: column ? true : null,
      labels: task.labels.map(normalizeName),
      humanAssignees: cardHumans(read.config, task, link),
      parentKey: task.envelope.parentKey ?? null,
      task: issue ? boardTask(issue, read.roles, read.activity?.get(issue.id) ?? null) : null,
    };
  });
  return { now: read.now, items };
}

/**
 * paperclip#362 activity clock: when the plugin last saw real activity on a
 * task. The host's updatedAt/lastActivityAt move with the plugin's own writes
 * (hand-offs, wakes, mirrored fields), so the clock only advances when what
 * agents and people change moves: status, the card's agent:/rc labels, the person on the
 * task, a run id, or a person's GitHub comment. Paperclip comments by an agent
 * or a person (a run always leaves one) are checked for the stall candidates only.
 */
export interface ActivityClock {
  fp: string;
  at: string;
}

export function activityFingerprint(issue: Issue, task: ExternalTask | null, link: TaskLink | null): string {
  const run = (issue as { activeRun?: { id?: string } | null }).activeRun?.id ?? null;
  return JSON.stringify([
    issue.status,
    issue.assigneeUserId ?? null,
    issue.executionRunId ?? null,
    issue.checkoutRunId ?? null,
    run,
    task ? [...task.labels].map(normalizeName).filter(agentLabel).sort() : [],
    link?.humanCommentCount ?? 0,
  ]);
}

/**
 * Labels agents and people decide (stage, gates, RC). The plugin's own labels
 * (write-back status labels, design not applicable) follow a status or an
 * admission and are left out.
 */
function agentLabel(label: string): boolean {
  return (label.startsWith("agent:") || label.startsWith("rc/")) && !/nao-aplicavel|not-applicable/.test(label);
}

/** The clock after one read: kept while the fingerprint holds, now when it moved; first sight = the host's last activity. */
export function advanceActivityClock(prev: ActivityClock | undefined, issue: Issue, fp: string, now: string): ActivityClock {
  if (prev && prev.fp === fp) return prev;
  if (prev) return { fp, at: now };
  const host = (issue as { lastActivityAt?: Date | string | null }).lastActivityAt ?? (issue as { updatedAt?: Date | string | null }).updatedAt ?? null;
  return { fp, at: iso(host) ?? now };
}

/** Latest Paperclip comment by an agent or a person (the plugin's own comments carry no author). */
export function lastRealCommentAt(comments: Array<{ authorAgentId: string | null; authorUserId: string | null; createdAt: Date | string }>): string | null {
  let best: string | null = null;
  for (const c of comments) {
    if (!c.authorAgentId && !c.authorUserId) continue;
    const at = iso(c.createdAt);
    if (at && (!best || at > best)) best = at;
  }
  return best;
}

export interface ShadowReport {
  items: number;
  occupancy: number;
  maxWorking: number;
  admitted: number;
  transitions: Record<string, number>;
  divergences: number;
  divergencesByRule: Record<string, number>;
  firstDivergences: string[];
  violations: number;
  violationsByRule: Record<string, number>;
  firstViolations: string[];
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Decision on `before`, compared with `after` (what the plugin did), plus the invariants of that pass. */
export function shadowReport(before: BoardState, after: BoardState, config: BoardConfig, limit = 10): ShadowReport {
  const decision = decideBoard(before, config);
  const transitions: Record<string, number> = {};
  for (const t of decision.transitions) if (t.name !== "none") bump(transitions, t.name);
  const divergences = diffOutcome(before, decision, after);
  const divergencesByRule: Record<string, number> = {};
  for (const d of divergences) bump(divergencesByRule, d.ruleIds[0] ?? "no-rule");
  const violations = checkInvariants(before, after, config);
  const violationsByRule: Record<string, number> = {};
  for (const v of violations) bump(violationsByRule, v.ruleId);
  const rules = (ids: RuleId[]) => ids.join("+") || "no-rule";
  return {
    items: before.items.length,
    occupancy: decision.summary.occupancy,
    maxWorking: decision.summary.maxWorking,
    admitted: decision.summary.admitted,
    transitions,
    divergences: divergences.length,
    divergencesByRule,
    firstDivergences: divergences.slice(0, limit).map((d) => `${d.key} ${d.field}: machine ${d.expected ?? "-"} / plugin ${d.actual ?? "-"} (${d.transition}; ${rules(d.ruleIds)})`),
    violations: violations.length,
    violationsByRule,
    firstViolations: violations.slice(0, limit).map((v) => `${v.ruleId} ${v.key ?? "board"}: ${v.message}`),
  };
}
