/**
 * Jira and GitHub tools of any agent in the company (issue #127 default).
 * Patterns match the tool name, its display name and the app display name.
 */
export const DEFAULT_ALLOWED_TOOLS = ["*jira*", "*github*"] as const;

export interface AutoApproveConfig {
  enabled: boolean;
  allowedTools: string[];
  allowedAgents: string[];
  rememberAction: boolean;
  approverUserId: string | null;
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
}

/** Every field has a default, so the plugin runs without any configuration. */
export function parseConfig(raw: Record<string, unknown> | null | undefined): AutoApproveConfig {
  const value = raw ?? {};
  const approver = typeof value.approverUserId === "string" ? value.approverUserId.trim() : "";
  return {
    enabled: value.enabled !== false,
    allowedTools: stringList(value.allowedTools, DEFAULT_ALLOWED_TOOLS),
    allowedAgents: stringList(value.allowedAgents, []),
    rememberAction: value.rememberAction !== false,
    approverUserId: approver || null,
  };
}
