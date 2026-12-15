import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Activity } from "lucide-react";
import type { DashboardHeartbeatAlertAgent, DashboardHeartbeatAlerts } from "@paperclipai/shared";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { agentsApi } from "../api/agents";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { agentUrl, cn } from "../lib/utils";

export const AGENT_PULSE_CARD_ID = "agent-pulse";

/** Formats a silence duration as "1d 9h" / "10h 30m" / "45m". */
export function formatSilence(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** Banner title for the attention summary, or null when every agent has a pulse. */
export function heartbeatAttentionTitle(alerts: DashboardHeartbeatAlerts | undefined): string | null {
  if (!alerts) return null;
  const count = alerts.late + alerts.noPulse;
  if (count === 0) return null;
  return `${count} agent${count === 1 ? "" : "s"} without heartbeat for more than ${alerts.defaultThresholdHours}h`;
}

export function heartbeatAttentionDetail(alerts: DashboardHeartbeatAlerts): string {
  const parts: string[] = [];
  if (alerts.noPulse > 0) parts.push(`${alerts.noPulse} no pulse (> ${alerts.noPulseHours}h)`);
  if (alerts.late > 0) parts.push(`${alerts.late} late`);
  return parts.join(" · ");
}

/** Status badge: color + dot + text, never color alone. */
export function HeartbeatHealthBadge({ health }: { health: DashboardHeartbeatAlertAgent["heartbeatHealth"] }) {
  const noPulse = health === "no_pulse";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        noPulse
          ? "bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-200"
          : "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-200",
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", noPulse ? "bg-red-500" : "bg-amber-500")} aria-hidden />
      {noPulse ? "No pulse" : "Late"}
    </span>
  );
}

function WakeNowButton({ agent, companyId }: { agent: DashboardHeartbeatAlertAgent; companyId: string }) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const wake = useMutation({
    mutationFn: () => agentsApi.wakeup(agent.id, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "heartbeat_alert_wake",
    }, companyId),
    onSuccess: (result) => {
      setMessage("id" in result ? "Woken" : (result.message ?? "Skipped"));
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
    },
    onError: (error) => setMessage(error instanceof Error ? error.message : "Wake failed"),
  });
  return (
    <span className="inline-flex items-center gap-2">
      {message ? <span className="text-xs text-muted-foreground">{message}</span> : null}
      <Button size="sm" variant="outline" onClick={() => wake.mutate()} disabled={wake.isPending}>
        {wake.isPending ? "Waking…" : "Wake now"}
      </Button>
    </span>
  );
}

/**
 * Dashboard card listing only the agents out of pulse, worst first
 * (ControleOnline/paperclip#113). Hidden when every watched agent is healthy.
 */
export function AgentPulseCard({ alerts, companyId }: { alerts: DashboardHeartbeatAlerts; companyId: string }) {
  if (alerts.agents.length === 0) return null;
  return (
    <Card id={AGENT_PULSE_CARD_ID} className="block py-0 overflow-hidden" data-testid="agent-pulse-card">
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-muted-foreground" aria-hidden />
          <h3 className="text-sm font-semibold">Agent pulse</h3>
        </div>
        <span className="text-xs text-muted-foreground">{heartbeatAttentionDetail(alerts)}</span>
      </div>
      <ul className="divide-y divide-border">
        {alerts.agents.map((agent) => (
          <li key={agent.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
            <Link to={agentUrl(agent)} className="min-w-0 flex-1 text-sm font-medium truncate hover:underline">
              {agent.name}
            </Link>
            <HeartbeatHealthBadge health={agent.heartbeatHealth} />
            <span className="w-32 text-xs text-muted-foreground" title={agent.lastHeartbeatAt ?? undefined}>
              {agent.lastHeartbeatAt
                ? `${timeAgo(agent.lastHeartbeatAt)} (${formatSilence(agent.silenceSeconds)})`
                : "Never"}
            </span>
            <span className="w-20 text-xs text-muted-foreground">Alert {agent.thresholdHours}h</span>
            <WakeNowButton agent={agent} companyId={companyId} />
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between px-4 py-2 border-t border-border text-xs text-muted-foreground">
        <span>{alerts.healthy} healthy agent{alerts.healthy === 1 ? "" : "s"} hidden</span>
        <Link to="/agents" className="hover:underline">View all agents →</Link>
      </div>
    </Card>
  );
}
