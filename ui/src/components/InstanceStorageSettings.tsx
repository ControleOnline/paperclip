import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { StorageBackendStatus, StorageProvider } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { Button } from "./ui/button";
import { queryKeys } from "../lib/queryKeys";

const PROVIDER_LABELS: Record<StorageProvider, string> = {
  local_disk: "Local disk",
  database: "Database",
  s3: "S3 bucket",
};

const PROVIDER_HINTS: Record<StorageProvider, string> = {
  local_disk: "Files live on this server's disk. Back up the storage directory separately.",
  database: "Files live in the Postgres database, so the database backup also covers them.",
  s3: "Files live in the configured S3-compatible bucket.",
};

function statusCode(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Instance-admin control for where attachments and other stored files live.
 * Switching copies every object to the new backend, verifies each copy, and
 * only then makes it active.
 */
export function InstanceStorageSettings() {
  const queryClient = useQueryClient();
  const [removeSource, setRemoveSource] = useState(false);
  const storageQuery = useQuery({
    queryKey: queryKeys.instance.storage,
    queryFn: () => instanceSettingsApi.getStorage(),
    retry: false,
    refetchInterval: (query) => ((query.state.data as StorageBackendStatus | undefined)?.migration?.status === "running" ? 2_000 : false),
  });
  const migrateMutation = useMutation({
    mutationFn: (provider: StorageProvider) => instanceSettingsApi.startStorageMigration({ provider, removeSource }),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.instance.storage, status);
    },
  });

  // Only instance admins can read this; everyone else simply does not see it.
  if (storageQuery.error && [401, 403].includes(statusCode(storageQuery.error) ?? 0)) return null;
  if (!storageQuery.data) {
    return storageQuery.error ? (
      <section>
        <h2 className="text-sm font-semibold">File storage</h2>
        <p className="text-sm text-destructive">{describeError(storageQuery.error).body}</p>
      </section>
    ) : null;
  }

  const status = storageQuery.data;
  const migration = status.migration;
  const running = migration?.status === "running";
  const processed = migration ? migration.copied + migration.skipped + migration.failed : 0;
  const percent = migration && migration.total > 0 ? Math.min(100, Math.round((processed / migration.total) * 100)) : 0;
  const mutationError = migrateMutation.error ? describeError(migrateMutation.error).body : null;

  return (
    <section>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <h2 className="text-sm font-semibold">File storage</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Where issue attachments, images and other uploaded files are kept. Switching copies every existing file to
            the new backend and checks each copy (size and SHA-256) before the new backend becomes active. Files stay
            readable during the move.
          </p>
        </div>

        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="File storage backend">
          {status.selectableProviders.map((provider) => {
            const active = provider === status.activeProvider;
            return (
              <Button
                key={provider}
                type="button"
                size="sm"
                variant={active ? "default" : "outline"}
                role="radio"
                aria-checked={active}
                disabled={active || running || migrateMutation.isPending}
                title={PROVIDER_HINTS[provider]}
                onClick={() => migrateMutation.mutate(provider)}
              >
                {PROVIDER_LABELS[provider]}
              </Button>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">{PROVIDER_HINTS[status.activeProvider]}</p>

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={removeSource}
            disabled={running || migrateMutation.isPending}
            onChange={(event) => setRemoveSource(event.target.checked)}
          />
          After switching, delete each file from the old backend once its copy is verified
        </label>

        {mutationError ? <p className="text-sm text-destructive">{mutationError}</p> : null}

        {migration ? (
          <div className="space-y-2 rounded-md border px-3 py-2 text-sm" aria-live="polite">
            <div className="font-medium">
              {running ? "Moving files" : migration.status === "completed" ? "Last move finished" : "Last move failed"}:{" "}
              {PROVIDER_LABELS[migration.from]} → {PROVIDER_LABELS[migration.to]}
            </div>
            {running ? (
              <div className="h-2 w-full overflow-hidden rounded bg-muted">
                <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
              </div>
            ) : null}
            <div className="text-muted-foreground">
              {migration.total} file(s): {migration.copied} copied, {migration.skipped} already there, {migration.failed} failed
              {migration.removeSource ? `, ${migration.removed} removed from the old backend` : ""}.
            </div>
            {migration.error ? <div className="text-destructive">{migration.error}</div> : null}
            {migration.failures.length > 0 ? (
              <ul className="list-disc pl-5 text-xs text-muted-foreground">
                {migration.failures.slice(0, 5).map((failure) => (
                  <li key={failure.objectKey}>
                    <code>{failure.objectKey}</code>: {failure.error}
                  </li>
                ))}
              </ul>
            ) : null}
            {migration.status === "failed" ? (
              <Button size="sm" variant="outline" disabled={migrateMutation.isPending} onClick={() => migrateMutation.mutate(migration.to)}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
