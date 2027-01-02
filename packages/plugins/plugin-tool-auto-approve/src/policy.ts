import type { PluginPendingToolAction } from "@paperclipai/plugin-sdk";
import type { AutoApproveConfig } from "./config.js";

export type Eligibility =
  | { eligible: true }
  | { eligible: false; reason: "disabled" | "formal_approval" | "tool_not_allowed" | "destructive_needs_exact_name" | "agent_not_allowed" };

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function candidates(action: PluginPendingToolAction): string[] {
  return [action.toolName, action.toolDisplayName, action.appDisplayName].filter((v): v is string => !!v);
}

/** True when a pattern without wildcard names the tool exactly (case-insensitive). */
function exactToolMatch(patterns: string[], action: PluginPendingToolAction): boolean {
  const names = [action.toolName, action.toolDisplayName].filter((v): v is string => !!v).map((v) => v.toLowerCase());
  return patterns.some((p) => !p.includes("*") && names.includes(p.toLowerCase()));
}

/**
 * Decides whether a pending tool-action card can be approved without a human.
 * Anything outside the allow-lists stays pending, exactly as before (#127).
 */
export function evaluate(
  action: PluginPendingToolAction,
  config: AutoApproveConfig,
  agent: { id: string; name?: string | null; urlKey?: string | null } | null,
): Eligibility {
  if (!config.enabled) return { eligible: false, reason: "disabled" };
  // A production / board gate is never answered by a plugin.
  if (action.formalApprovalRequired) return { eligible: false, reason: "formal_approval" };
  const names = candidates(action);
  const toolAllowed = config.allowedTools.some((pattern) => {
    const re = globToRegExp(pattern);
    return names.some((name) => re.test(name));
  });
  if (!toolAllowed) return { eligible: false, reason: "tool_not_allowed" };
  // Wildcards ("*github*") never cover destructive actions: those need the exact tool name.
  if (action.risk === "destructive" && !exactToolMatch(config.allowedTools, action)) {
    return { eligible: false, reason: "destructive_needs_exact_name" };
  }
  if (config.allowedAgents.length > 0) {
    const keys = [agent?.id ?? action.requestedByAgentId, agent?.name, agent?.urlKey]
      .filter((v): v is string => !!v)
      .map((v) => v.toLowerCase());
    if (!config.allowedAgents.some((entry) => keys.includes(entry.toLowerCase()))) {
      return { eligible: false, reason: "agent_not_allowed" };
    }
  }
  return { eligible: true };
}

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[-_]?key|credential|cookie|private[-_]?key|bearer)/i;
const SECRET_VALUE = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "…";
  if (typeof value === "string") return value.replace(SECRET_VALUE, "[redacted]");
  if (Array.isArray(value)) return value.map((entry) => redact(entry, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, SECRET_KEY.test(key) ? "[redacted]" : redact(entry, depth + 1)]),
    );
  }
  return value;
}

/** Arguments summary for the audit line: secrets redacted, ~120 chars. */
export function summarizeArgs(summary: unknown, max = 120): string {
  if (summary === null || summary === undefined) return "sem argumentos";
  let text: string;
  try {
    text = typeof summary === "string" ? String(redact(summary)) : JSON.stringify(redact(summary));
  } catch {
    text = "[argumentos ilegíveis]";
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
