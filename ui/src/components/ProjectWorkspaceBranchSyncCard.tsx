import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ProjectWorkspace, ProjectWorkspaceBranchSyncStatus } from "@paperclipai/shared";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { projectsApi } from "../api/projects";

const STATUS_LABELS: Record<ProjectWorkspaceBranchSyncStatus, string> = {
  synced: "Synced",
  up_to_date: "Up to date",
  local_changes: "Local changes kept",
  ahead: "Local commits kept",
  diverged: "Diverged",
  branch_mismatch: "Other branch checked out",
  error: "Sync failed",
};

type FormState = { enabled: boolean; branch: string; intervalMinutes: string };

function formFromWorkspace(workspace: ProjectWorkspace): FormState {
  return {
    enabled: workspace.branchSync?.enabled ?? false,
    branch: workspace.branchSync?.branch ?? "",
    intervalMinutes: String(workspace.branchSync?.intervalMinutes ?? 0),
  };
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 py-1.5 sm:flex-row sm:items-start sm:gap-3">
      <div className="shrink-0 text-xs text-muted-foreground sm:w-28">{label}</div>
      <div className="min-w-0 flex-1 text-sm">{children}</div>
    </div>
  );
}

/**
 * Keeps a local checkout on a remote branch. Paperclip fetches and fast-forwards it before
 * agent runs; local changes or a diverged history are reported here and never overwritten.
 */
export function ProjectWorkspaceBranchSyncCard({
  projectId,
  workspace,
  companyId,
  onChanged,
}: {
  projectId: string;
  workspace: ProjectWorkspace;
  companyId?: string;
  onChanged: () => void;
}) {
  const [form, setForm] = useState<FormState>(() => formFromWorkspace(workspace));
  const [error, setError] = useState<string | null>(null);
  const initial = formFromWorkspace(workspace);
  const initialKey = `${initial.enabled}:${initial.branch}:${initial.intervalMinutes}`;
  useEffect(() => {
    setForm(formFromWorkspace(workspace));
    // Reset only when the stored configuration changes, not on each sync outcome.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id, initialKey]);

  const save = useMutation({
    mutationFn: (branchSync: { enabled: boolean; branch: string; intervalMinutes: number } | null) =>
      projectsApi.updateWorkspace(projectId, workspace.id, { branchSync }, companyId),
    onSuccess: () => {
      setError(null);
      onChanged();
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Failed to save branch sync."),
  });
  const syncNow = useMutation({
    mutationFn: () => projectsApi.syncWorkspaceBranch(projectId, workspace.id, companyId),
    onSuccess: () => {
      setError(null);
      onChanged();
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Failed to sync the workspace."),
  });

  const isDirty = form.enabled !== initial.enabled || form.branch.trim() !== initial.branch
    || form.intervalMinutes.trim() !== initial.intervalMinutes;
  const hasLocalPath = Boolean(workspace.cwd);
  const state = workspace.branchSync?.state ?? null;
  const busy = save.isPending || syncNow.isPending;

  const submit = () => {
    const branch = form.branch.trim();
    if (!branch) {
      if (form.enabled) {
        setError("Enter the branch to follow, for example master.");
        return;
      }
      save.mutate(null);
      return;
    }
    const intervalMinutes = Number(form.intervalMinutes.trim() || "0");
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 0 || intervalMinutes > 1440) {
      setError("Minimum minutes between syncs must be a whole number from 0 to 1440.");
      return;
    }
    save.mutate({ enabled: form.enabled, branch, intervalMinutes });
  };

  return (
    <Card className="block p-5">
      <div className="space-y-1">
        <div className="text-xs font-medium uppercase tracking-(--tracking-eyebrow) text-muted-foreground">Branch sync</div>
        <h2 className="text-lg font-semibold">Keep in sync with a branch</h2>
        <p className="text-sm text-muted-foreground">
          Before agent runs, Paperclip fetches the branch from origin and fast-forwards this checkout. Local changes and diverged history are kept and reported here.
        </p>
      </div>
      <Separator className="my-4" />
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm">Sync automatically</span>
          <ToggleSwitch
            aria-label="Sync automatically"
            checked={form.enabled}
            disabled={!hasLocalPath}
            onCheckedChange={(enabled) => setForm((current) => ({ ...current, enabled }))}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-1.5">
            <span className="text-xs font-medium uppercase tracking-(--tracking-eyebrow) text-muted-foreground">Branch</span>
            <input
              aria-label="Branch"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm outline-none"
              value={form.branch}
              onChange={(event) => setForm((current) => ({ ...current, branch: event.target.value }))}
              placeholder="master"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-xs font-medium uppercase tracking-(--tracking-eyebrow) text-muted-foreground">Min. minutes between syncs</span>
            <input
              aria-label="Minimum minutes between syncs"
              inputMode="numeric"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm outline-none"
              value={form.intervalMinutes}
              onChange={(event) => setForm((current) => ({ ...current, intervalMinutes: event.target.value }))}
              placeholder="0"
            />
          </label>
        </div>
        {!hasLocalPath ? (
          <p className="text-sm text-muted-foreground">Set a local path for this workspace before turning on branch sync.</p>
        ) : null}
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <Button className="w-full sm:w-auto" disabled={!isDirty || busy} onClick={submit}>
            {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Save branch sync
          </Button>
          <Button
            variant="outline"
            className="w-full sm:w-auto"
            disabled={busy || isDirty || !workspace.branchSync || !hasLocalPath}
            onClick={() => syncNow.mutate()}
          >
            {syncNow.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Sync now
          </Button>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>
      </div>
      {workspace.branchSync ? (
        <>
          <Separator className="my-4" />
          <Row label="Status">{state ? STATUS_LABELS[state.status] : "Not synced yet"}</Row>
          <Row label="Commit">
            <span className="break-all font-mono text-xs">{state?.headCommit?.slice(0, 12) ?? "Unknown"}</span>
          </Row>
          {state?.remoteCommit && state.remoteCommit !== state.headCommit ? (
            <Row label={`origin/${workspace.branchSync.branch}`}>
              <span className="break-all font-mono text-xs">{state.remoteCommit.slice(0, 12)}</span>
            </Row>
          ) : null}
          <Row label="Last sync">
            <span className="font-mono text-xs">{state?.lastSyncedAt ? new Date(state.lastSyncedAt).toLocaleString() : "Never"}</span>
          </Row>
          {state && state.lastAttemptAt !== state.lastSyncedAt ? (
            <Row label="Last attempt">
              <span className="font-mono text-xs">{new Date(state.lastAttemptAt).toLocaleString()}</span>
            </Row>
          ) : null}
          {state?.message ? <p className="mt-2 text-sm text-muted-foreground">{state.message}</p> : null}
        </>
      ) : null}
    </Card>
  );
}
