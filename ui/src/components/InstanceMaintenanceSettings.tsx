import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AutoUpdateRunRecord, AutoUpdateSettings, BackupRunRecord } from "@paperclipai/shared";
import { DEFAULT_AUTO_UPDATE_SETTINGS } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { queryKeys } from "@/lib/queryKeys";

function formatTime(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function shortSha(value: string | null | undefined) {
  return value ? value.slice(0, 12) : "—";
}

function formatBytes(value: number | null) {
  if (value === null) return "—";
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

const RUN_STATUS_LABELS: Record<AutoUpdateRunRecord["status"], string> = {
  running: "Running",
  succeeded: "Updated",
  no_change: "No change",
  failed: "Failed",
  rolled_back: "Rolled back",
  skipped: "Skipped",
};

/**
 * Native auto-update settings, runner state, and the update + backup
 * history. Rendered inside Instance settings → General for instance admins.
 */
export function InstanceMaintenanceSettings({
  settings,
  disabled,
  onSave,
}: {
  settings: AutoUpdateSettings | undefined;
  disabled: boolean;
  onSave: (next: AutoUpdateSettings) => void;
}) {
  const queryClient = useQueryClient();
  const current = settings ?? DEFAULT_AUTO_UPDATE_SETTINGS;
  const [draft, setDraft] = useState<AutoUpdateSettings>(current);
  const [checkMessage, setCheckMessage] = useState<string | null>(null);

  useEffect(() => {
    setDraft(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.enabled, current.repo, current.branch, current.time]);

  const maintenanceQuery = useQuery({
    queryKey: queryKeys.instance.maintenance,
    queryFn: () => instanceSettingsApi.getMaintenance(),
    refetchInterval: 30_000,
    retry: false,
  });

  const checkMutation = useMutation({
    mutationFn: instanceSettingsApi.checkAutoUpdate,
    onMutate: () => setCheckMessage(null),
    onSuccess: async (check) => {
      setCheckMessage(check.message ?? check.outcome.replace(/_/g, " "));
      await queryClient.invalidateQueries({ queryKey: queryKeys.instance.maintenance });
    },
    onError: (error) => setCheckMessage(describeError(error).body),
  });

  // Non-admins (403) and cloud-managed instances do not get this section.
  if (maintenanceQuery.isError) return null;
  const status = maintenanceQuery.data;
  const autoUpdate = status?.autoUpdate;
  const dirty =
    draft.enabled !== current.enabled
    || draft.repo !== current.repo
    || draft.branch !== current.branch
    || draft.time !== current.time;

  return (
    <section>
      <div className="space-y-5">
        <div className="space-y-1.5">
          <h2 className="text-sm font-semibold">Automatic updates</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Once a day at the configured time Paperclip checks the branch head, requires its published
            payload release, and asks the update runner to install it. The service restarts only when no
            agent run is active, and rolls back automatically if <code>/api/health</code> fails afterwards.
            The current and the previous payload are kept on disk.
          </p>
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="text-sm">Enable automatic updates</div>
          <ToggleSwitch
            checked={draft.enabled}
            onCheckedChange={() => setDraft({ ...draft, enabled: !draft.enabled })}
            disabled={disabled}
            aria-label="Toggle automatic updates"
          />
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          <label className="space-y-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Repository</div>
            <Input value={draft.repo} disabled={disabled} onChange={(event) => setDraft({ ...draft, repo: event.target.value })} />
          </label>
          <label className="space-y-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Branch</div>
            <Input value={draft.branch} disabled={disabled} onChange={(event) => setDraft({ ...draft, branch: event.target.value })} />
          </label>
          <label className="space-y-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Daily time{status?.timeZone ? ` (${status.timeZone})` : ""}
            </div>
            <Input type="time" value={draft.time} disabled={disabled} onChange={(event) => setDraft({ ...draft, time: event.target.value })} />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={disabled || !dirty} onClick={() => onSave(draft)}>
            Save update settings
          </Button>
          <Button size="sm" variant="outline" disabled={checkMutation.isPending || dirty} onClick={() => checkMutation.mutate()}>
            {checkMutation.isPending ? "Checking..." : "Check and update now"}
          </Button>
          {checkMessage ? <span className="text-sm text-muted-foreground">{checkMessage}</span> : null}
        </div>

        {autoUpdate ? (
          <div className="grid gap-3 md:grid-cols-4">
            <Status label="Installed" value={autoUpdate.installed ? `${autoUpdate.installed.version} · ${shortSha(autoUpdate.installed.sha)}` : "Not a managed install"} />
            <Status label="Previous payload" value={autoUpdate.installed?.previous[0] ? `${autoUpdate.installed.previous[0].version} · ${shortSha(autoUpdate.installed.previous[0].sha)}` : "—"} />
            <Status label="Next check" value={formatTime(autoUpdate.nextCheckAt)} />
            <Status
              label="Last check"
              value={autoUpdate.lastCheck ? `${autoUpdate.lastCheck.outcome.replace(/_/g, " ")} · ${formatTime(autoUpdate.lastCheck.checkedAt)}` : "—"}
            />
          </div>
        ) : null}

        {autoUpdate?.pendingRequest ? (
          <div
            className={
              autoUpdate.runnerStale
                ? "rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
                : "rounded-lg bg-accent/20 px-3 py-2 text-sm text-muted-foreground"
            }
          >
            Update to {shortSha(autoUpdate.pendingRequest.targetSha)} requested at {formatTime(autoUpdate.pendingRequest.requestedAt)}.{" "}
            {autoUpdate.runnerStale
              ? "The update runner has not picked it up. Install it with the units printed by `paperclipai auto-update units`."
              : "Waiting for the update runner."}
          </div>
        ) : null}

        {autoUpdate?.lastCheck?.message ? (
          <div className="text-sm text-muted-foreground">{autoUpdate.lastCheck.message}</div>
        ) : null}

        <div className="space-y-1.5">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Update history</h3>
          {autoUpdate && autoUpdate.runs.length > 0 ? (
            <HistoryTable
              headers={["Started", "Status", "Phase", "From → To", "Details"]}
              rows={autoUpdate.runs.map((run) => [
                formatTime(run.startedAt),
                RUN_STATUS_LABELS[run.status] ?? run.status,
                run.phase.replace(/_/g, " "),
                `${shortSha(run.fromSha)} → ${shortSha(run.toSha)}`,
                run.message ?? (run.restarted ? "Restarted" : ""),
              ])}
            />
          ) : (
            <div className="text-sm text-muted-foreground">No update runs yet.</div>
          )}
        </div>

        <div className="space-y-1.5">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Backup and retention history
            {status?.backups.enabled === false ? " (automatic backups disabled)" : ""}
          </h3>
          {status && status.backups.runs.length > 0 ? (
            <HistoryTable
              headers={["Finished", "Trigger", "Status", "Size", "Pruned", "Details"]}
              rows={status.backups.runs.map((run: BackupRunRecord) => [
                formatTime(run.finishedAt),
                run.trigger,
                run.status,
                formatBytes(run.sizeBytes),
                run.prunedCount === null ? "—" : String(run.prunedCount),
                run.message ?? run.backupFile?.split(/[\\/]/).pop() ?? "",
              ])}
            />
          ) : (
            <div className="text-sm text-muted-foreground">No backup runs recorded yet.</div>
          )}
        </div>
      </div>
    </section>
  );
}

function Status({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-sm font-medium break-words">{value}</div>
    </div>
  );
}

function HistoryTable({ headers, rows }: { headers: string[]; rows: string[][] }) {
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full text-left text-sm">
        <thead className="bg-accent/30 text-xs text-muted-foreground">
          <tr>
            {headers.map((header) => (
              <th key={header} className="px-3 py-2 font-medium">{header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-t border-border">
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="px-3 py-2 align-top">{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
