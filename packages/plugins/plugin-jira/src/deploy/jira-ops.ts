import { textToAdf } from "../adf.js";
import type { JiraClient, JiraTransition } from "../jira-client.js";

export interface DeployTask {
  id: string;
  key: string;
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Jira tasks currently in `status`, optionally scoped by `scopeJql`. */
export async function tasksInStatus(client: JiraClient, status: string, scopeJql: string): Promise<DeployTask[]> {
  const jql = `${scopeJql ? `(${scopeJql}) AND ` : ""}status = ${quote(status)} ORDER BY key ASC`;
  const issues = await client.searchAll(jql, 500);
  return issues.map((i) => ({ id: i.id, key: i.key }));
}

/**
 * The transition that moves a task to `targetStatus`, found by its ID, its
 * name, or the ID/name of the status it leads to.
 */
export async function findTransition(client: JiraClient, task: DeployTask, targetStatus: string): Promise<JiraTransition> {
  const target = targetStatus.trim().toLowerCase();
  const transitions = await client.getTransitions(task.id);
  const transition = transitions.find(
    (t) => t.id === targetStatus || t.name.trim().toLowerCase() === target || t.to?.id === targetStatus || t.to?.name?.trim().toLowerCase() === target,
  );
  if (!transition) {
    throw new Error(`no transition to "${targetStatus}" (available: ${transitions.map((t) => `${t.name}→${t.to?.name ?? "?"}`).join(", ") || "none"})`);
  }
  return transition;
}

export async function commentAndTransition(client: JiraClient, task: DeployTask, comment: string, targetStatus: string): Promise<void> {
  let transition: JiraTransition;
  try {
    transition = await findTransition(client, task, targetStatus);
  } catch (error) {
    throw new Error(`${task.key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  await client.addComment(task.id, textToAdf(comment));
  await client.transition(task.id, transition.id);
}
