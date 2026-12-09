import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { FolderTree, Loader2 } from "lucide-react";
import type { CompanySecret, CompanySecretProviderConfig } from "@paperclipai/shared";
import {
  secretsApi,
  type InstanceKeyBackupResult,
  type LocalSecretMoveReport,
} from "../../api/secrets";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AgentSelect, type AgentMultiSelectOption } from "../../components/AgentMultiSelect";

/**
 * TeamPass vault parts (ControleOnline fork #89): the connection form, the
 * "move local secrets" flow and the instance key backup.
 */

export type TeamPassVaultFormFields = {
  tpUrl: string;
  tpLogin: string;
  tpApiKeySecretId: string;
  tpPasswordSecretId: string;
  tpFolderId: string;
  tpFolderLabel: string;
  tpCacheTtlSeconds: string;
  tpVersionCheckEnabled: boolean;
  tpVersionCheckAgentId: string;
};

export const EMPTY_TEAMPASS_FORM_FIELDS: TeamPassVaultFormFields = {
  tpUrl: "",
  tpLogin: "",
  tpApiKeySecretId: "",
  tpPasswordSecretId: "",
  tpFolderId: "",
  tpFolderLabel: "",
  tpCacheTtlSeconds: "60",
  tpVersionCheckEnabled: true,
  tpVersionCheckAgentId: "",
};

export function teamPassFormFieldsFromConfig(config: unknown): TeamPassVaultFormFields {
  const record = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : "");
  return {
    tpUrl: text("url"),
    tpLogin: text("login"),
    tpApiKeySecretId: text("apiKeySecretId"),
    tpPasswordSecretId: text("passwordSecretId"),
    tpFolderId: record.folderId === undefined || record.folderId === null ? "" : String(record.folderId),
    tpFolderLabel: text("folderLabel"),
    tpCacheTtlSeconds: record.cacheTtlSeconds === undefined ? "60" : String(record.cacheTtlSeconds),
    tpVersionCheckEnabled: record.versionCheckEnabled !== false,
    tpVersionCheckAgentId: text("versionCheckAgentId"),
  };
}

export function buildTeamPassConfig(form: TeamPassVaultFormFields): Record<string, unknown> {
  const ttl = Number.parseInt(form.tpCacheTtlSeconds, 10);
  return {
    url: form.tpUrl.trim(),
    login: form.tpLogin.trim(),
    apiKeySecretId: form.tpApiKeySecretId,
    passwordSecretId: form.tpPasswordSecretId,
    folderId: form.tpFolderId ? Number(form.tpFolderId) : null,
    folderLabel: form.tpFolderLabel.trim() || null,
    cacheTtlSeconds: Number.isFinite(ttl) && ttl >= 0 ? Math.min(ttl, 3600) : 60,
    versionCheckEnabled: form.tpVersionCheckEnabled,
    versionCheckAgentId: form.tpVersionCheckAgentId || null,
  };
}

/** First missing piece of the connection, phrased for the person filling the form. */
export function teamPassFormError(form: TeamPassVaultFormFields, requireFolder: boolean): string | null {
  if (!form.tpUrl.trim()) return "Enter the TeamPass address, such as https://pass.example.com.";
  try {
    const url = new URL(form.tpUrl.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
  } catch {
    return "The TeamPass address must start with https://";
  }
  if (!form.tpLogin.trim()) return "Enter the TeamPass service user.";
  if (!form.tpApiKeySecretId) return "Choose the secret that holds the TeamPass API key.";
  if (!form.tpPasswordSecretId) return "Choose the secret that holds the service user's password.";
  if (requireFolder && !form.tpFolderId) return "Load the folders and choose where this company's secrets go.";
  return null;
}

function Field({ label, htmlFor, hint, children }: { label: string; htmlFor: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-sm font-medium" htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function TeamPassVaultFields({
  companyId,
  form,
  onChange,
  secrets,
  agents,
}: {
  companyId: string;
  form: TeamPassVaultFormFields;
  onChange: (patch: Partial<TeamPassVaultFormFields>) => void;
  secrets: CompanySecret[];
  agents: AgentMultiSelectOption[];
}) {
  const [folders, setFolders] = useState<Array<{ id: string; label: string }>>([]);
  const [folderError, setFolderError] = useState<string | null>(null);
  // Only Paperclip-encrypted company secrets can hold the TeamPass login.
  const credentialSecrets = secrets
    .filter((secret) => secret.provider === "local_encrypted" && secret.scope === "company" && secret.status === "active")
    .sort((a, b) => a.name.localeCompare(b.name));
  const loadFolders = useMutation({
    mutationFn: () =>
      secretsApi.providerConfigDiscoveryPreview(companyId, {
        provider: "teampass",
        config: { ...buildTeamPassConfig(form), folderId: null, folderLabel: null },
        pageSize: 100,
      }),
    onSuccess: (preview) => {
      setFolderError(preview.candidates.length === 0 ? "The service user can't see any folder in TeamPass." : null);
      setFolders(
        preview.candidates.map((candidate) => ({
          id: String((candidate.config as unknown as Record<string, unknown>).folderId ?? ""),
          label: candidate.displayName,
        })),
      );
    },
    onError: (error) => {
      setFolders([]);
      setFolderError(describeError(error).body);
    },
  });
  const connectionReady = teamPassFormError(form, false) === null;
  const folderOptions = folders.length > 0
    ? folders
    : form.tpFolderId
      ? [{ id: form.tpFolderId, label: form.tpFolderLabel || "Current folder" }]
      : [];

  const secretSelect = (id: string, value: string, key: "tpApiKeySecretId" | "tpPasswordSecretId") => (
    <NativeSelect id={id} value={value} onChange={(event) => onChange({ [key]: event.target.value })}>
      <option value="">Choose a secret…</option>
      {credentialSecrets.map((secret) => (
        <option key={secret.id} value={secret.id}>{secret.name}</option>
      ))}
    </NativeSelect>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="TeamPass address" htmlFor="teampass-url" hint="The address you open TeamPass at.">
          <Input
            id="teampass-url"
            value={form.tpUrl}
            onChange={(event) => onChange({ tpUrl: event.target.value })}
            placeholder="https://pass.example.com"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field label="Service user" htmlFor="teampass-login" hint="TeamPass user with API access to the folder.">
          <Input
            id="teampass-login"
            value={form.tpLogin}
            onChange={(event) => onChange({ tpLogin: event.target.value })}
            placeholder="paperclip"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field label="API key" htmlFor="teampass-api-key" hint="A Paperclip-encrypted secret with the TeamPass API key.">
          {secretSelect("teampass-api-key", form.tpApiKeySecretId, "tpApiKeySecretId")}
        </Field>
        <Field label="Service user password" htmlFor="teampass-password" hint="A Paperclip-encrypted secret with the user's password.">
          {secretSelect("teampass-password", form.tpPasswordSecretId, "tpPasswordSecretId")}
        </Field>
      </div>
      {credentialSecrets.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Create the API key and the password as secrets stored by Paperclip first. They are the only TeamPass
          credentials that stay in Paperclip.
        </p>
      ) : null}
      <Field label="Folder for this company's secrets" htmlFor="teampass-folder">
        <div className="flex gap-2">
          <NativeSelect
            id="teampass-folder"
            value={form.tpFolderId}
            disabled={folderOptions.length === 0}
            onChange={(event) => {
              const chosen = folderOptions.find((folder) => folder.id === event.target.value);
              onChange({ tpFolderId: event.target.value, tpFolderLabel: chosen?.label ?? "" });
            }}
          >
            <option value="">{folderOptions.length === 0 ? "Load the folders first" : "Choose a folder…"}</option>
            {folderOptions.map((folder) => (
              <option key={folder.id} value={folder.id}>{folder.label}</option>
            ))}
          </NativeSelect>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={!connectionReady || loadFolders.isPending}
            onClick={() => loadFolders.mutate()}
          >
            {loadFolders.isPending ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <FolderTree className="mr-1 h-3.5 w-3.5" />}
            Load folders
          </Button>
        </div>
        {folderError ? <p className="text-xs text-destructive" role="alert">{folderError}</p> : null}
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Keep values in memory for" htmlFor="teampass-cache" hint="Seconds. 0 reads TeamPass on every use.">
          <Input
            id="teampass-cache"
            type="number"
            min={0}
            max={3600}
            value={form.tpCacheTtlSeconds}
            onChange={(event) => onChange({ tpCacheTtlSeconds: event.target.value })}
          />
        </Field>
      </div>
      <label className="flex items-start gap-2.5 text-sm">
        <Checkbox
          className="mt-0.5"
          checked={form.tpVersionCheckEnabled}
          onCheckedChange={(checked) => onChange({ tpVersionCheckEnabled: checked === true })}
        />
        <span className="flex flex-col gap-0.5">
          <span>Keep TeamPass up to date</span>
          <span className="text-xs text-muted-foreground">
            Paperclip compares this TeamPass with the newest stable release and opens one upgrade task per new version.
          </span>
        </span>
      </label>
      {form.tpVersionCheckEnabled ? (
        <Field label="Upgrade tasks go to" htmlFor="teampass-version-agent" hint="Leave empty to use the DevOps agent.">
          <AgentSelect
            id="teampass-version-agent"
            agents={agents}
            value={form.tpVersionCheckAgentId}
            onChange={(agentId) => onChange({ tpVersionCheckAgentId: agentId })}
            placeholder="DevOps agent"
          />
        </Field>
      ) : null}
    </div>
  );
}

function EntryList({ title, entries }: { title: string; entries: Array<{ secretId: string; name: string; reason?: string }> }) {
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm font-medium">{title} ({entries.length})</p>
      <ul className="max-h-40 overflow-y-auto rounded-md border border-border text-sm">
        {entries.map((entry) => (
          <li key={entry.secretId} className="border-b border-border px-3 py-1.5 last:border-b-0">
            <span>{entry.name}</span>
            {entry.reason ? <span className="block text-xs text-muted-foreground">{entry.reason}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TeamPassMoveSecretsDialog({
  config,
  onOpenChange,
  onMoved,
}: {
  config: CompanySecretProviderConfig | null;
  onOpenChange: (open: boolean) => void;
  onMoved: () => void;
}) {
  const [report, setReport] = useState<LocalSecretMoveReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preview = useMutation({
    mutationFn: (id: string) => secretsApi.moveLocalSecretsToVault(id, true),
    onSuccess: (result) => setReport(result),
    onError: (err) => setError(describeError(err).body),
  });
  const move = useMutation({
    mutationFn: (id: string) => secretsApi.moveLocalSecretsToVault(id, false),
    onSuccess: (result) => {
      setReport(result);
      onMoved();
    },
    onError: (err) => setError(describeError(err).body),
  });
  const configId = config?.id ?? null;
  useEffect(() => {
    setReport(null);
    setError(null);
    if (configId) preview.mutate(configId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configId]);

  const done = report && !report.dryRun;
  return (
    <Dialog open={Boolean(config)} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-(--sz-85vh) overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Move secrets to {config?.displayName ?? "TeamPass"}</DialogTitle>
          <DialogDescription>
            Each value is written to TeamPass and Paperclip keeps only the reference. The earlier copy stays in
            Paperclip as a previous version, so nothing is deleted.
          </DialogDescription>
        </DialogHeader>
        {preview.isPending || move.isPending ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> {move.isPending ? "Moving secrets…" : "Checking what would move…"}
          </p>
        ) : null}
        {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
        {report ? (
          <div className="flex flex-col gap-4">
            {done ? (
              <>
                <EntryList title="Moved" entries={report.moved} />
                <EntryList title="Failed" entries={report.failed} />
              </>
            ) : (
              <>
                {report.planned.length === 0 ? (
                  <p className="text-sm text-muted-foreground">There are no secrets stored by Paperclip to move.</p>
                ) : null}
                <EntryList title="Will move" entries={report.planned} />
              </>
            )}
            <EntryList title="Stay in Paperclip" entries={report.skipped} />
          </div>
        ) : null}
        <div className="flex items-center justify-end gap-3">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {done ? "Close" : "Cancel"}
          </Button>
          {!done && report && report.planned.length > 0 ? (
            <Button type="button" disabled={move.isPending} onClick={() => configId && move.mutate(configId)}>
              {move.isPending ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
              Move {report.planned.length} {report.planned.length === 1 ? "secret" : "secrets"}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function TeamPassBackupKeysDialog({
  config,
  onOpenChange,
}: {
  config: CompanySecretProviderConfig | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [result, setResult] = useState<InstanceKeyBackupResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const backup = useMutation({
    mutationFn: (id: string) => secretsApi.backupInstanceKeys(id),
    onSuccess: (data) => setResult(data),
    onError: (err) => setError(describeError(err).body),
  });
  const configId = config?.id ?? null;
  useEffect(() => {
    setResult(null);
    setError(null);
  }, [configId]);
  return (
    <Dialog open={Boolean(config)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Back up instance keys</DialogTitle>
          <DialogDescription>
            Saves Paperclip&apos;s secrets master key and decision signing key as new items in {config?.displayName ?? "TeamPass"}.
            Without them, a restored database can&apos;t read the secrets Paperclip encrypts itself.
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
        {result ? (
          <ul className="flex flex-col gap-1 text-sm">
            {result.saved.map((entry) => (
              <li key={entry.key}>Saved {entry.key} as “{entry.label}”.</li>
            ))}
            {result.failed.map((entry) => (
              <li key={entry.key} className="text-destructive">{entry.key}: {entry.reason}</li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-center justify-end gap-3">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {result ? "Close" : "Cancel"}
          </Button>
          {result ? null : (
            <Button type="button" disabled={backup.isPending} onClick={() => configId && backup.mutate(configId)}>
              {backup.isPending ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
              Back up keys
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
