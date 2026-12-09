import type { Agent } from "@paperclipai/shared";
import { Clock, Shuffle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  activeProviderLimit, formatLimitCountdown, formatWeeklyLimitDate, isWeeklyProviderLimit, useCountdownNow,
} from "@/lib/provider-limit";

// ControleOnline fork (#14, #18): the provider limit countdown shown next to an
// agent and its tasks, and the model the agent uses right now.

type LimitAgent = Pick<Agent, "providerLimit" | "name">;

function exactTime(iso: string) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : iso;
}

function limitTitle(agent: LimitAgent): string {
  const limit = agent.providerLimit!;
  if (limit.kind === "model_fallback") {
    return [
      `${agent.name} uses a fallback model because of a provider limit.`,
      limit.activeModel ? `Now: ${limit.activeModel}.` : null,
      limit.primaryModel ? `Primary: ${limit.primaryModel}.` : null,
      `The primary model returns at ${exactTime(limit.resetAt)}.`,
    ].filter(Boolean).join(" ");
  }
  const weekly = isWeeklyProviderLimit(limit) ? "weekly " : "";
  return `${agent.name} reached its ${weekly}provider usage limit. New work starts at ${exactTime(limit.resetAt)}${
    limit.reported ? "" : " (no reset time was reported, so Paperclip waits a default period)"
  }.`;
}

/**
 * A compact countdown badge. `provider_limit` says when the agent works again;
 * `model_fallback` says when its primary model returns. Tasks pass
 * `blockingOnly` because a fallback model does not hold their work.
 */
export function AgentProviderLimitBadge({
  agent,
  blockingOnly = false,
  className,
}: {
  agent: LimitAgent | null | undefined;
  blockingOnly?: boolean;
  className?: string;
}) {
  const now = useCountdownNow(agent?.providerLimit?.resetAt);
  const limit = activeProviderLimit(agent, now);
  if (!agent || !limit || (blockingOnly && limit.kind !== "provider_limit")) return null;
  const countdown = formatLimitCountdown(limit.resetAt, now);
  if (!countdown) return null;
  const blocking = limit.kind === "provider_limit";
  // ControleOnline fork (#88): a weekly limit names its date, not a countdown of days.
  const weekly = isWeeklyProviderLimit(limit);
  return (
    <Badge
      variant="outline"
      data-testid="agent-provider-limit"
      data-kind={limit.kind}
      title={limitTitle(agent)}
      aria-label={weekly ? `Weekly limit until ${formatWeeklyLimitDate(limit.resetAt)}`
        : blocking ? `Provider limit, back in ${countdown}` : `Fallback model, primary in ${countdown}`}
      className={cn(
        "px-1.5 text-(length:--text-nano)",
        blocking
          ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
          : "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
        className,
      )}
    >
      {blocking ? <Clock /> : <Shuffle />}
      <span className="font-mono">{weekly ? `Weekly limit until ${formatWeeklyLimitDate(limit.resetAt)}`
        : blocking ? `Back in ${countdown}` : `Fallback · primary in ${countdown}`}</span>
    </Badge>
  );
}

function modelOf(agent: Pick<Agent, "adapterType" | "adapterConfig">): string {
  const model = (agent.adapterConfig as Record<string, unknown> | null | undefined)?.model;
  return `${agent.adapterType}/${typeof model === "string" && model ? model : "default model"}`;
}

/** The agent page line: the model in use now and why. */
export function AgentModelStatus({ agent }: { agent: Pick<Agent, "providerLimit" | "name" | "adapterType" | "adapterConfig"> }) {
  const now = useCountdownNow(agent.providerLimit?.resetAt);
  const limit = activeProviderLimit(agent, now);
  const hasConfig = Object.keys((agent.adapterConfig as Record<string, unknown> | null | undefined) ?? {}).length > 0;
  const activeModel = limit?.activeModel ?? (hasConfig ? modelOf(agent) : null);
  if (!limit && !activeModel) return null;
  const countdown = limit ? formatLimitCountdown(limit.resetAt, now) : null;
  return (
    <div data-testid="agent-model-status" className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {activeModel ? (
        <span className="min-w-0 truncate">
          Model in use: <span className="font-mono text-foreground">{activeModel}</span>
        </span>
      ) : null}
      {limit && countdown ? (
        <>
          <AgentProviderLimitBadge agent={agent} />
          <span className="min-w-0 truncate">
            {limit.kind === "model_fallback"
              ? `Fallback for a provider limit${limit.since ? ` since ${exactTime(limit.since)}` : ""}${
                limit.primaryModel ? `; returns to ${limit.primaryModel} at ${exactTime(limit.resetAt)}` : `; primary returns at ${exactTime(limit.resetAt)}`
              }.`
              : `${isWeeklyProviderLimit(limit) ? "Weekly limit" : "Provider limit"}${
                limit.since ? ` since ${exactTime(limit.since)}` : ""}; new work starts at ${exactTime(limit.resetAt)}.`}
          </span>
        </>
      ) : null}
    </div>
  );
}

const TERMINAL_TASK_STATUSES = new Set(["done", "cancelled"]);

/** On a task page: the assignee waits for its provider limit. */
export function TaskAgentProviderLimitNotice({
  agent,
  taskStatus,
}: {
  agent: LimitAgent | null | undefined;
  taskStatus: string;
}) {
  const now = useCountdownNow(agent?.providerLimit?.resetAt);
  const limit = activeProviderLimit(agent, now);
  if (!agent || !limit || limit.kind !== "provider_limit" || TERMINAL_TASK_STATUSES.has(taskStatus)) return null;
  const countdown = formatLimitCountdown(limit.resetAt, now);
  if (!countdown) return null;
  return (
    <div
      data-testid="task-agent-provider-limit"
      className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
    >
      <Clock className="h-3.5 w-3.5 shrink-0" />
      <span>
        {agent.name} reached its {isWeeklyProviderLimit(limit) ? "weekly " : ""}provider usage limit. Work on this task resumes in{" "}
        <span className="font-mono">{countdown}</span> ({exactTime(limit.resetAt)}).
      </span>
    </div>
  );
}
