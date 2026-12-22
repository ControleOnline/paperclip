import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RotateCcw } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { agentsApi, type AgentScheduledRetriesReleaseResult } from "../../api/agents";
import { queryKeys } from "../../lib/queryKeys";
import { useToastActions } from "../../context/ToastContext";
import { t, useTranslation } from "@/i18n";

const I18N = "agents.scheduledRetryRelease";

const INACTIVE_STATES = ["paused", "terminated", "pending_approval"];

export function isAgentInactiveForRetryRelease(agent: Pick<Agent, "status"> & { lifecycleState?: string | null }) {
  return INACTIVE_STATES.includes(agent.status) || (agent.lifecycleState ? INACTIVE_STATES.includes(agent.lifecycleState) : false);
}

export function describeRetryReleaseResult(result: AgentScheduledRetriesReleaseResult) {
  // Counts are rendered as "label: N" instead of plural forms: the locale validator requires every
  // locale to share English's key set, so per-language plural categories (_few/_many) can't be declared.
  const parts = [t(`${I18N}.result.promoted`, { count: result.promoted })];
  if (result.waiting > 0) parts.push(t(`${I18N}.result.waiting`, { count: result.waiting }));
  if (result.gateSuppressed > 0) parts.push(t(`${I18N}.result.gateSuppressed`, { count: result.gateSuppressed }));
  if (result.alreadyPromoted > 0) parts.push(t(`${I18N}.result.alreadyPromoted`, { count: result.alreadyPromoted }));
  return parts.join(" · ");
}

/**
 * Manual "release quota retry" button (paperclip#170). Only rendered when the
 * agent holds scheduled_retry runs (quota, AI pool wait, transient retries).
 */
export function AgentScheduledRetryRelease({
  agent,
  companyId,
}: {
  agent: Agent;
  companyId?: string | null;
}) {
  const { t: tr } = useTranslation();
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const scheduled = useQuery({
    queryKey: queryKeys.agents.scheduledRetries(agent.id),
    queryFn: () => agentsApi.scheduledRetries(agent.id, companyId ?? undefined),
    refetchInterval: 30_000,
  });
  const release = useMutation({
    mutationFn: () => agentsApi.releaseScheduledRetries(agent.id, companyId ?? undefined),
    onSuccess: (result) => {
      pushToast({ title: tr(`${I18N}.successTitle`), body: describeRetryReleaseResult(result), tone: "success" });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.scheduledRetries(agent.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
    },
    onError: (error) => {
      pushToast({
        title: tr(`${I18N}.errorTitle`),
        body: error instanceof Error ? error.message : String(error),
        tone: "error",
      });
    },
  });

  const total = scheduled.data?.total ?? 0;
  if (total === 0) return null;
  const inactive = isAgentInactiveForRetryRelease(agent);

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => setConfirmOpen(true)}
        disabled={inactive || release.isPending}
        title={inactive ? tr(`${I18N}.inactiveHint`) : undefined}
        data-testid="agent-release-scheduled-retry"
      >
        {release.isPending ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />}
        {tr(`${I18N}.button`, { count: total })}
      </Button>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr(`${I18N}.dialogTitle`)}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr(`${I18N}.dialogDescription`, { count: total, agent: agent.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tr(`${I18N}.cancel`)}</AlertDialogCancel>
            <AlertDialogAction onClick={() => release.mutate()}>{tr(`${I18N}.confirm`)}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
