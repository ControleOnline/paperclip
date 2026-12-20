import type { Issue } from "@paperclipai/plugin-sdk";
import { normalizeName, type GitHubConnectorConfig } from "./config.js";
import type { ExternalTask, TaskLink } from "./types.js";

/**
 * Human ownership of a GitHub task (#190): a task in a status where people
 * work, with a person assigned, belongs to that person and the orchestrator
 * stops working on it until the person hands it back.
 */

const WAKEABLE = new Set(["todo", "in_progress"]);

type OwnershipConfig = Pick<GitHubConnectorConfig, "agentLogins" | "humanWorkStatuses" | "runMode">;

/** What release and resume need from the sync engine. */
export interface OwnershipPort {
  config: OwnershipConfig;
  now(): string;
  keyOf(link: TaskLink, task: ExternalTask): string;
  updateIssue(issueId: string, patch: { status: "backlog" | "todo" }): Promise<Issue>;
  comment(issueId: string, body: string): Promise<void>;
  wake(link: TaskLink, issue: Issue, reason: string): Promise<boolean>;
  saveLink(link: TaskLink): Promise<unknown>;
}

function columnOf(task: ExternalTask): string {
  return normalizeName(task.envelope.projectColumn ?? "");
}

/** Assignees that are people: not a bot, the connector account or an agent login. */
export function assignedHumans(config: Pick<OwnershipConfig, "agentLogins">, task: ExternalTask): string[] {
  const agents = new Set(config.agentLogins.map(normalizeName));
  return task.assignees.filter((a) => !a.isBot && !a.isConnectorServiceAccount && !agents.has(normalizeName(a.externalUserId))).map((a) => a.externalUserId);
}

/** Human assignees of a task in a status where people work; empty otherwise. */
export function workingHumans(config: OwnershipConfig, task: ExternalTask): string[] {
  const column = columnOf(task);
  if (!column || !config.humanWorkStatuses.includes(column)) return [];
  return assignedHumans(config, task);
}

/** The person that owns an unlinked task, or null. */
export function humanOwner(config: OwnershipConfig, task: ExternalTask): string | null {
  return workingHumans(config, task)[0] ?? null;
}

/**
 * Called by every inbound pass: the people assigned as last seen from GitHub.
 * The orchestrator's hand-on snapshots this list, so a person assigned after
 * the move is never taken for one that was already there.
 */
export function recordSeenHumans(config: OwnershipConfig, link: TaskLink, task: ExternalTask): void {
  link.seenHumans = assignedHumans(config, task).map(normalizeName);
}

/**
 * Called by the outbound when the orchestrator itself moves the issue to a
 * column (#171): the humans known at that moment are the ones seen before the
 * move, not the ones the next poll finds (QA rejection of #240).
 */
export function stampHandOn(link: TaskLink, column: string): void {
  if (link.humanRelease) return;
  link.agentHandOn = { column, humans: [...(link.seenHumans ?? [])] };
}

/**
 * The person that took a linked task, or null. The orchestrator's own hand-on
 * is not a person taking it: only a person missing from the hand-on snapshot,
 * or a Working the orchestrator did not set, takes the task.
 */
export function linkedHumanOwner(config: OwnershipConfig, link: TaskLink, task: ExternalTask): string | null {
  const column = columnOf(task);
  const humans = workingHumans(config, task);
  const handOn = link.agentHandOn;
  // A move that has not landed in GitHub yet keeps its snapshot.
  const pending = !!link.expectedExternalState && !!handOn && normalizeName(link.expectedExternalState) === normalizeName(handOn.column);
  if (handOn && normalizeName(handOn.column) !== column && !pending) link.agentHandOn = null;
  const ownMove = !!link.expectedExternalState && normalizeName(link.expectedExternalState) === column;
  // Links handed on before the outbound stamped the snapshot fall back to the
  // humans seen at the last inbound pass before this one.
  if (ownMove && !link.humanRelease && !link.agentHandOn) link.agentHandOn = { column, humans: [...(link.seenHumans ?? humans.map(normalizeName))] };
  const known = new Set(link.agentHandOn && normalizeName(link.agentHandOn.column) === column ? link.agentHandOn.humans : []);
  return humans.find((h) => !known.has(normalizeName(h))) ?? null;
}

/**
 * A person took the task: an active issue goes back to backlog with one note
 * and is not woken; history, comments and links are kept.
 */
export async function releaseToHuman(port: OwnershipPort, link: TaskLink, issue: Issue, task: ExternalTask, human: string): Promise<void> {
  if (WAKEABLE.has(issue.status)) {
    link.humanRelease = { login: human, at: port.now(), column: task.envelope.projectColumn ?? null, previousStatus: issue.status };
    await port.updateIssue(issue.id, { status: "backlog" });
    await port.comment(issue.id, `${port.keyOf(link, task)} está em **${task.envelope.projectColumn}** com responsável humano (@${human}). A task é dessa pessoa: o orquestrador parou e não vai retomar até ela devolver a task.`);
  }
  link.baseSnapshot.stateName = task.state.name;
  link.baseSnapshot.stateCategory = task.state.category;
  link.lastExternalRevision = task.revision;
  link.lastInboundAt = port.now();
  recordSeenHumans(port.config, link, task);
  await port.saveLink(link);
}

/**
 * The person handed the task back: no human assignee is left in a column where
 * people work. Both an explicit reassignment inside Working and a move of the
 * card out of the human columns count as a handback; the note says which. A
 * task the release parked in backlog returns to todo and is woken.
 */
export async function resumeFromHuman(port: OwnershipPort, link: TaskLink, issue: Issue, task: ExternalTask): Promise<Issue> {
  const release = link.humanRelease;
  if (!release) return issue;
  link.humanRelease = null;
  const to = task.assignees.map((a) => `@${a.externalUserId}`).join(", ") || "nenhum responsável";
  const column = task.envelope.projectColumn ?? task.state.name;
  const how = port.config.humanWorkStatuses.includes(columnOf(task))
    ? `reatribuiu a task dentro de **${column}**`
    : `o card foi movido para **${column}**, fora das colunas de trabalho humano`;
  await port.comment(issue.id, `Transferência registrada: @${release.login} devolveu ${port.keyOf(link, task)} ao orquestrador em ${port.now()}: ${how} (responsável agora: ${to}; com a pessoa desde ${release.at}).`);
  if (issue.status !== "backlog" || port.config.runMode !== "symphony_compatible" || task.state.category === "terminal") return issue;
  const updated = await port.updateIssue(issue.id, { status: "todo" });
  await port.wake(link, updated, "github_human_handback");
  return updated;
}
