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

const INACTIVE_STATES = ["paused", "terminated", "pending_approval"];

export function isAgentInactiveForRetryRelease(agent: Pick<Agent, "status"> & { lifecycleState?: string | null }) {
  return INACTIVE_STATES.includes(agent.status) || (agent.lifecycleState ? INACTIVE_STATES.includes(agent.lifecycleState) : false);
}

export function describeRetryReleaseResult(result: AgentScheduledRetriesReleaseResult) {
  const parts = [`${result.promoted} liberado(s) para a fila`];
  if (result.waiting > 0) parts.push(`${result.waiting} aguardando limpeza`);
  if (result.gateSuppressed > 0) parts.push(`${result.gateSuppressed} bloqueado(s) por regra`);
  if (result.alreadyPromoted > 0) parts.push(`${result.alreadyPromoted} já liberado(s)`);
  return parts.join(", ");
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
      pushToast({ title: "Retry liberado", body: describeRetryReleaseResult(result), tone: "success" });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.scheduledRetries(agent.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
    },
    onError: (error) => {
      pushToast({
        title: "Não foi possível liberar o retry",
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
        title={inactive ? "Agente pausado ou inativo: liberar o retry não despausa o agente" : undefined}
        data-testid="agent-release-scheduled-retry"
      >
        {release.isPending ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />}
        Liberar retry agora ({total})
      </Button>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Liberar retry agora?</AlertDialogTitle>
            <AlertDialogDescription>
              {total} execução(ões) de {agent.name} aguardando cota ou retry voltam para a fila agora,
              sem esperar o reset. O limite de uma execução por agente continua valendo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => release.mutate()}>Liberar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
