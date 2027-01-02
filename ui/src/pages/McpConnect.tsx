import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, HelpCircle, Paperclip } from "lucide-react";
import { Link, useParams } from "@/lib/router";
import type { McpConnection, McpConnectionRequest, McpDotPairingPreview } from "@paperclipai/shared";
import { deriveInitials, Identity } from "@/components/Identity";
import { assistantConnectionDisplayName } from "./apps/connection-owner";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button, buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { CompanyPatternIcon } from "@/components/CompanyPatternIcon";
import { useResilientFetch } from "@/hooks/useResilientFetch";
import { api } from "../api/client";
import { classifyError, describeError } from "../api/errors";
import { cn } from "@/lib/utils";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { useTranslation } from "@/i18n";

const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;

// Bundle known-origin icons so opening consent never contacts a client-selected site.
// Client-supplied names never select branding.
function ClientOrigin({ origin }: { origin: string }) {
  const [failed, setFailed] = useState(false);
  let favicon: string | undefined;
  try {
    const url = new URL(origin);
    if (url.origin === "https://claude.ai") favicon = "/brands/claude-color.svg";
    else if (["https://chatgpt.com", "https://chat.openai.com", "https://openai.com"].includes(url.origin)) favicon = "/brands/codex-color.svg";
  } catch { /* An unavailable origin keeps the neutral site icon. */ }
  return <div className="flex items-center gap-2 text-sm text-muted-foreground">
    {favicon && !failed ? <img src={favicon} alt="" className="size-4 shrink-0 object-contain" referrerPolicy="no-referrer" crossOrigin="anonymous" onError={() => setFailed(true)} /> : <Globe className="size-4 shrink-0" aria-hidden="true" />}
    <bdi className="min-w-0 break-all">{origin}</bdi>
  </div>;
}

// The shared QueryErrorState renders an English headline; these screens show a
// translated one (#167). describeError only produces English text (its fixed copy
// or the server's reason), so that detail is shown only in English; other locales
// keep the translated headline alone instead of mixing languages. Retry is left
// out when retrying cannot help, as in QueryErrorState.
const NOT_RETRYABLE = new Set(["auth", "forbidden", "not_found"]);
function TranslatedErrorState({ error, message, retryLabel, onRetry, retrying }: { error: unknown; message: string; retryLabel: string; onRetry: () => void; retrying: boolean }) {
  const { i18n } = useTranslation();
  const english = !i18n.language || i18n.language.startsWith("en");
  const { body } = describeError(error);
  return <div role="alert" data-query-view="error" className="space-y-2 text-sm">
    <p className="text-destructive">{message}</p>
    {english && body && body !== message && <p className="text-muted-foreground">{body}</p>}
    {!NOT_RETRYABLE.has(classifyError(error)) && <Button type="button" variant="outline" size="sm" className="max-sm:min-h-11" disabled={retrying} onClick={onRetry}>{retryLabel}</Button>}
  </div>;
}

export function McpConnectPage({ agentPairingOnly = false }: { agentPairingOnly?: boolean } = {}) {
  const { id = "" } = useParams();
  return <McpConnectRequest key={id} id={id} agentPairingOnly={agentPairingOnly} />;
}

export function McpDevicePage({ initialCode }: { initialCode?: string } = {}) {
  const [code, setCode] = useState(initialCode ?? new URLSearchParams(window.location.search).get("user_code") ?? "");
  const [submitted, setSubmitted] = useState(code);
  const { t } = useTranslation();
  if (submitted) return <McpConnectRequest key={submitted} id={submitted} device onEditCode={() => setSubmitted("")} />;
  return <div className="mx-auto max-w-xl py-10"><Card className="space-y-4 p-6"><div className="flex items-center gap-3"><Paperclip className="size-8 shrink-0" /><h1 className="min-w-0 text-xl font-semibold">{t("mcpConnect.deviceTitle")}</h1></div>
    <form className="space-y-4" onSubmit={event => { event.preventDefault(); setSubmitted(code.trim()); }}>
      <label htmlFor="device-code" className="text-sm">{t("mcpConnect.deviceCodeLabel")}</label>
      <Input id="device-code" autoComplete="off" value={code} onChange={event => setCode(event.target.value)} required maxLength={12} />
      <div className="flex justify-end"><Button type="submit">{t("mcpConnect.continue")}</Button></div>
    </form></Card></div>;
}

function McpConnectRequest({ id, device = false, agentPairingOnly = false, onEditCode }: { id: string; device?: boolean; agentPairingOnly?: boolean; onEditCode?: () => void }) {
  const requestPrefix = agentPairingOnly ? "/dot-mcp/requests" : "/mcp/requests";
  const [companyId, setCompanyId] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [writeEnabled, setWriteEnabled] = useState(true);
  // Personal connections: the organizations the person explicitly checked (#167).
  // null until the request loads; then pinned so a refetch never changes it.
  const [checkedIds, setCheckedIds] = useState<string[] | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const { t } = useTranslation();
  const [deviceResult, setDeviceResult] = useState<"approved" | "denied" | null>(null);
  const request = useQuery({ queryKey: [device ? "mcp-device" : agentPairingOnly ? "dot-mcp-request" : "mcp-request", id], queryFn: () => api.get<McpConnectionRequest>(device ? `/mcp/device?user_code=${encodeURIComponent(id)}` : `${requestPrefix}/${encodeURIComponent(id)}`) });
  const requestView = useQueryView(request);
  const data = request.data;
  const trimmedPairingCode = pairingCode.trim();
  const previewEnabled = Boolean(data?.agentConnection) && !device && PAIRING_CODE_PATTERN.test(trimmedPairingCode);
  // A read-only preview behind a POST. The code is part of the key so an older
  // preview is dropped the moment the code changes and a late response for an
  // old code is ignored; it stays in this component's memory, never in the
  // shared query cache.
  const preview = useResilientFetch({
    key: ["dot-pairing-preview", requestPrefix, id, trimmedPairingCode],
    enabled: previewEnabled,
    fetcher: (signal) => api.post<McpDotPairingPreview>(`${requestPrefix}/${encodeURIComponent(id)}/dot-pairing/preview`, { pairingCode: trimmedPairingCode }, { signal }),
  });
  const pairingPreview = previewEnabled && (preview.view.kind === "ready" || preview.view.kind === "stale") ? preview.data ?? null : null;
  const previewPending = previewEnabled && (preview.view.kind === "loading" || preview.view.kind === "reconnecting");
  const selectedCompanyId = data?.requestedCompanyId ?? (companyId || data?.companies[0]?.id || "");
  // Pin the default once loaded so a refetch cannot silently switch organizations.
  useEffect(() => {
    if (!companyId && !data?.requestedCompanyId && data?.companies[0]) setCompanyId(data.companies[0].id);
  }, [companyId, data]);
  // Initial selection: a request pinned to one organization checks only that one;
  // a person with exactly one organization gets it checked; with several, none is
  // checked so every organization is an explicit choice. The first default is
  // pinned, so a later refetch never checks an organization on its own.
  const defaultCheckedIds = !data || data.agentConnection ? [] : data.requestedCompanyId ? [data.requestedCompanyId] : data.companies.length === 1 ? [data.companies[0]!.id] : [];
  const defaultKey = defaultCheckedIds.join(",");
  useEffect(() => {
    if (checkedIds !== null || !data || data.requiresSignIn || data.agentConnection) return;
    setCheckedIds(defaultKey ? defaultKey.split(",") : []);
  }, [checkedIds, data, defaultKey]);
  const effectiveCheckedIds = checkedIds ?? defaultCheckedIds;
  const clientName = data?.clientName.trim();
  const assistantName = clientName && !/^(assistant|mcp client)$/i.test(clientName) ? clientName : t("mcpConnect.defaultAssistant");
  const clientOrigin = data?.clientOrigin || data?.redirectOrigin;
  const company = data?.companies.find((item) => item.id === selectedCompanyId);
  const personal = Boolean(data && !data.agentConnection);
  // Only organizations still offered by the server count; a vanished one is never replaced.
  const checkedCompanies = data?.companies.filter((item) => effectiveCheckedIds.includes(item.id)) ?? [];
  const checkedCount = checkedCompanies.length;
  const canWriteChecked = checkedCompanies.some((item) => item.canWrite);
  const canApproveWrites = personal ? Boolean(canWriteChecked && writeEnabled) : Boolean(!data?.agentConnection && company?.canWrite && writeEnabled);
  const allowWrites = Boolean(data?.requestedWrite && canApproveWrites);
  const allowConfiguration = Boolean(data?.requestedConfigure && canApproveWrites);
  const toggleCompany = (targetId: string, checked: boolean) => setCheckedIds((current) => {
    const rest = (current ?? defaultCheckedIds).filter((value) => value !== targetId);
    return checked ? [...rest, targetId] : rest;
  });
  const consentBody = (decision: "approve" | "deny") => personal
    // Personal consent sends the explicit selection; the server rejects an empty
    // list or any organization the person does not belong to.
    ? { decision, ...(decision === "approve" ? { companyIds: checkedCompanies.map((item) => item.id) } : {}), allowWrites: decision === "approve" && allowWrites, allowConfiguration: decision === "approve" && allowConfiguration }
    : { decision, companyId: selectedCompanyId || undefined, allowWrites: decision === "approve" && allowWrites, allowConfiguration: decision === "approve" && allowConfiguration };
  const consent = useMutation({
    mutationFn: (decision: "approve" | "deny") => api.post<{ redirectUrl?: string; status?: "approved" | "denied" }>(device ? "/mcp/device/consent" : `/mcp/requests/${encodeURIComponent(id)}/consent`, { ...consentBody(decision), ...(device ? { userCode: id } : {}) }),
    onSuccess: ({ redirectUrl, status }) => { if (device && status) setDeviceResult(status); else if (redirectUrl) window.location.assign(redirectUrl); },
  });
  const pairDot = useMutation({
    mutationFn: () => api.post<{ redirectUrl: string }>(`${requestPrefix}/${encodeURIComponent(id)}/dot-pairing`, { pairingCode: pairingCode.trim() }),
    onSuccess: ({ redirectUrl }) => { setPairingCode(""); window.location.assign(redirectUrl); },
  });
  if (deviceResult) return <div className="mx-auto max-w-xl py-10"><Card className="block space-y-4 p-6"><Paperclip className="size-8" /><h1 className="text-xl font-semibold">{deviceResult === "approved" ? t("mcpConnect.deviceApprovedTitle") : t("mcpConnect.deviceDeniedTitle")}</h1><p className="text-sm">{deviceResult === "approved" ? t("mcpConnect.deviceApprovedBody") : t("mcpConnect.deviceDeniedBody")}</p><Button variant="outline" asChild><Link to="/">{t("mcpConnect.backToPaperclip")}</Link></Button></Card></div>;
  const returnPath = device ? `/mcp-device?user_code=${encodeURIComponent(id)}` : `${agentPairingOnly ? "/dot-connect" : "/mcp-connect"}/${id}`;
  return <div className="mx-auto max-w-xl py-10">
    <Card className="block space-y-4 p-6">
      <div className="flex items-center gap-3">
        <Paperclip className="size-8 shrink-0 text-foreground" role="img" aria-label="Paperclip" />
        <h1 className="min-w-0 break-words text-xl font-semibold">{t("mcpConnect.titleBefore")}<bdi>{assistantName}</bdi>{t("mcpConnect.titleAfter")}</h1>
      </div>
      {clientOrigin && <ClientOrigin key={clientOrigin} origin={clientOrigin} />}
      {!device && data?.redirectOrigin && data.redirectOrigin !== clientOrigin && <ClientOrigin key={data.redirectOrigin} origin={data.redirectOrigin} />}
      {device && <p className="text-sm">{t("mcpConnect.confirmDeviceCode")} <strong className={cn("font-mono", ANALYTICS_NO_CAPTURE_CLASS)}>{id.toUpperCase()}</strong></p>}
      {(requestView.kind === "loading" || requestView.kind === "reconnecting") && <p role="status" className="text-sm text-muted-foreground">{t("mcpConnect.loading")}</p>}
      {requestView.kind === "error" && <TranslatedErrorState error={requestView.error} message={t("mcpConnect.loadError")} retryLabel={t("mcpConnect.retry")} onRetry={requestView.retry} retrying={requestView.isFetching} />}
      {requestView.kind === "error" && <p className="text-sm text-muted-foreground">{t("mcpConnect.startNew")}</p>}
      {device && requestView.kind === "error" && <Button variant="outline" onClick={onEditCode}>{t("mcpConnect.differentCode")}</Button>}
      {data?.agentConnection && !device && <form className="space-y-3" onSubmit={event => { event.preventDefault(); pairDot.mutate(); }}>
        <p className="text-sm">Enter the one-use code from Paperclip’s agent setup to review this connection’s access. Keep the code out of Bot chat. Access is granted only when you approve the named agent below.</p>
        <label htmlFor="dot-pairing-code" className="text-sm">Pairing code</label>
        <Input id="dot-pairing-code" type="password" autoComplete="off" value={pairingCode} onChange={event => setPairingCode(event.target.value)} required maxLength={32} />
        {previewPending && <p role="status" className="text-sm text-muted-foreground">Checking pairing code…</p>}
        {pairingPreview?.providerKind === "grok_bot" && <p className="text-sm font-medium">Allow this connection to work as {pairingPreview.agent.name} in {pairingPreview.company.name}.</p>}
        {pairingPreview && <dl className="space-y-2 rounded-md border border-border p-3 text-sm">
          <div><dt className="text-muted-foreground">Company</dt><dd>{pairingPreview.company.name} <span className="text-xs text-muted-foreground">({pairingPreview.company.id})</span></dd></div>
          <div><dt className="text-muted-foreground">Agent</dt><dd>{pairingPreview.agent.name} <span className="text-xs text-muted-foreground">({pairingPreview.agent.id})</span></dd></div>
          <div><dt className="text-muted-foreground">Permissions</dt><dd>{pairingPreview.permissions}</dd></div>
          {pairingPreview.authorizingPerson && <div><dt className="text-muted-foreground">Authorized by</dt><dd>{pairingPreview.authorizingPerson}</dd></div>}
          <div><dt className="text-muted-foreground">Access duration</dt><dd>{pairingPreview.accessDuration}</dd></div>
        </dl>}
        {previewEnabled && preview.view.kind === "error" && <QueryErrorState size="inline" error={preview.error} action="check this pairing code" onRetry={preview.view.retry} retrying={preview.view.isFetching} />}
        {pairDot.error && <p role="alert" className="text-sm text-destructive">{describeError(pairDot.error, { action: "connect Dot" }).body}</p>}
        <div className="flex justify-end"><Button type="submit" disabled={!pairingPreview || !PAIRING_CODE_PATTERN.test(trimmedPairingCode) || pairDot.isPending}>{pairDot.isPending ? "Connecting…" : "Allow agent connection"}</Button></div>
      </form>}
      {data && <>
        {data.requiresSignIn ? <Button asChild><Link to={`/auth?next=${encodeURIComponent(returnPath)}`}>{t("mcpConnect.signIn")}</Link></Button> : personal ? <>
          <fieldset className="space-y-2" disabled={consent.isPending}>
            <legend className="text-sm font-medium">{t("mcpConnect.organizations")}</legend>
            <div className="mb-2 flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground" data-testid="mcp-selected-count">{data.companies.length > 0 ? t("mcpConnect.selectedCount", { selected: checkedCount, total: data.companies.length }) : null}</span>
              <div className="flex items-center gap-2">
                {!data.requestedCompanyId && data.companies.length > 1 && <Button type="button" variant="link" size="sm" className="h-auto p-0" disabled={checkedCount === data.companies.length || consent.isPending} onClick={() => setCheckedIds(data.companies.map((item) => item.id))}>{t("mcpConnect.selectAll")}</Button>}
                <Button type="button" variant="ghost" size="icon-xs" className="max-sm:min-h-11 max-sm:min-w-11" aria-label={t("mcpConnect.help")} aria-expanded={helpOpen} aria-controls="mcp-connect-help" onClick={() => setHelpOpen((open) => !open)}><HelpCircle aria-hidden="true" /></Button>
              </div>
            </div>
            {helpOpen && <p id="mcp-connect-help" className="text-sm text-muted-foreground">{t("mcpConnect.helpText")}</p>}
            {data.companies.map((item) => {
              // A request pinned to one organization keeps it checked and fixed.
              const fixed = data.requestedCompanyId === item.id;
              const checked = effectiveCheckedIds.includes(item.id);
              return <label key={item.id} htmlFor={`mcp-company-${item.id}`} className="flex items-center gap-3 rounded-md border border-border p-3 text-sm">
                <Checkbox id={`mcp-company-${item.id}`} aria-label={item.name} data-company-id={item.id} checked={checked} disabled={fixed || consent.isPending} onCheckedChange={(value) => toggleCompany(item.id, value === true)} />
                <CompanyPatternIcon companyName={item.name} logoUrl={item.logoUrl} className="size-12 shrink-0 rounded-lg" />
                <span className="min-w-0 flex-1 break-words font-medium">{item.name}</span>
                {!item.canWrite && <Badge variant="outline">{t("mcpConnect.readOnly")}</Badge>}
              </label>;
            })}
            {!data.companies.length && <p className="text-sm text-muted-foreground">{data.requestedCompanyId ? t("mcpConnect.requestedUnavailable") : t("mcpConnect.noCompanies")}</p>}
          </fieldset>
          <p className="text-sm">{t("mcpConnect.readChecked")}</p>
          {(data.requestedWrite || data.requestedConfigure) && <label htmlFor="mcp-allow-writes" className="flex items-start gap-3 text-sm leading-6">
            <span className="flex h-6 shrink-0 items-center">
              <Checkbox id="mcp-allow-writes" checked={canApproveWrites} disabled={!canWriteChecked || consent.isPending} onCheckedChange={(checked) => setWriteEnabled(checked === true)} />
            </span>
            <span>{t("mcpConnect.writeChecked")}</span>
          </label>}
          {checkedCount > 0 && !canWriteChecked && <p className="text-sm text-muted-foreground">{t("mcpConnect.writeUnavailable")}</p>}
          {consent.error && <p role="alert" className="text-sm text-destructive">{describeError(consent.error).body}</p>}
          {checkedCount === 0 && data.companies.length > 0 && <p className="text-sm text-muted-foreground" data-testid="mcp-select-hint">{t("mcpConnect.selectAtLeastOne")}</p>}
          <div className="flex items-center justify-between gap-3">
            <Button variant="outline" disabled={consent.isPending} onClick={() => consent.mutate("deny")}>{t("mcpConnect.cancel")}</Button>
            <Button className="h-auto min-h-10 min-w-0 shrink whitespace-normal" data-testid="mcp-connect" disabled={checkedCount === 0 || consent.isPending} onClick={() => consent.mutate("approve")}>{consent.isPending ? t("mcpConnect.connecting") : checkedCount === 1 ? t("mcpConnect.connectOne") : checkedCount > 1 ? t("mcpConnect.connectMany", { count: checkedCount }) : t("mcpConnect.connectNone")}</Button>
          </div>
        </> : <>
          {data.requestedCompanyId ? <div className="flex items-center gap-4 rounded-md border border-border p-4">
            {company && <CompanyPatternIcon companyName={company.name} logoUrl={company.logoUrl} className="size-14 shrink-0 rounded-lg text-xl" />}
            <div className="min-w-0 space-y-1">
              <p className="text-xs text-muted-foreground">Organization</p>
              {company ? <p className="break-words text-lg font-semibold">{company.name}</p> : <p className="text-sm text-destructive">The selected organization is no longer available to this account. Cancel and reconnect from your assistant to choose an organization you can access.</p>}
            </div>
          </div> : <fieldset className="space-y-2" disabled={consent.isPending}>
            <legend className="mb-2 text-sm font-medium">Organization</legend>
            {data.companies.map((item) => <label key={item.id} className="flex items-center gap-3 rounded-md border border-border p-3 text-sm">
              <input type="radio" name="company" aria-label={item.name} value={item.id} checked={selectedCompanyId === item.id} onChange={() => setCompanyId(item.id)} />
              <CompanyPatternIcon companyName={item.name} logoUrl={item.logoUrl} className="size-12 shrink-0 rounded-lg" />
              <span className="min-w-0 break-words font-medium">{item.name}</span>
            </label>)}
            {!data.companies.length && <p className="text-sm text-muted-foreground">This account has no available organizations. Ask an organization owner to add you, then reconnect from your assistant.</p>}
          </fieldset>}
          {/* Agent (Dot) connections stay bound to exactly one organization. */}
          <p className="text-sm">{t("mcpConnect.dotIntro")}</p>
          {consent.error && <p role="alert" className="text-sm text-destructive">{describeError(consent.error).body}</p>}
          <div className="flex items-center justify-between gap-3">
            <Button variant="outline" disabled={consent.isPending} onClick={() => consent.mutate("deny")}>{t("mcpConnect.cancel")}</Button>
            <Button className="h-auto min-h-10 min-w-0 shrink whitespace-normal" disabled={!company || !company.canWrite || consent.isPending} onClick={() => consent.mutate("approve")}>{consent.isPending ? t("mcpConnect.connecting") : t("mcpConnect.connectDot")}</Button>
          </div>
        </>}
      </>}
    </Card>
  </div>;
}

export function AssistantConnectionsPage() {
  const client = useQueryClient();
  const { t, i18n } = useTranslation();
  // English keeps the shared possessive naming ("Dotta’s Codex connection"); other
  // locales get a translated name so the page has no mixed-language copy (#167).
  const connectionName = (connection: McpConnection) => {
    if (!i18n.language || i18n.language.startsWith("en")) return assistantConnectionDisplayName(connection);
    const owner = connection.user?.name.trim().split(/\s+/)[0]?.split("@")[0];
    return owner
      ? t("assistantConnections.connectionNameOwner", { client: connection.clientName.trim(), owner })
      : t("assistantConnections.connectionName", { client: connection.clientName.trim() });
  };
  const connections = useQuery({ queryKey: ["mcp-connections"], queryFn: () => api.get<McpConnection[]>("/mcp/connections") });
  const connectionsView = useQueryView(connections);
  const active = connections.data?.filter(connection => !connection.revokedAt);
  // The organization removal awaiting confirmation.
  const [pendingRemoval, setPendingRemoval] = useState<{ connectionId: string; companyId: string; companyName: string; last: boolean } | null>(null);
  // Revoking is the rare destructive action: it always asks first.
  const [pendingRevoke, setPendingRevoke] = useState<{ connectionId: string; name: string } | null>(null);
  const revoke = useMutation({ mutationFn: (id: string) => api.delete(`/mcp/connections/${id}`), onSuccess: (_, id) => {
    client.setQueryData<McpConnection[]>(["mcp-connections"], rows => rows?.filter(row => row.id !== id));
    return client.invalidateQueries({ queryKey: ["mcp-connections"] });
  } });
  const removeCompany = useMutation({
    mutationFn: ({ connectionId, companyId }: { connectionId: string; companyId: string }) =>
      api.delete<{ revoked: boolean; companyIds: string[] }>(`/mcp/connections/${encodeURIComponent(connectionId)}/companies/${encodeURIComponent(companyId)}`),
    onSuccess: (result, { connectionId }) => {
      client.setQueryData<McpConnection[]>(["mcp-connections"], rows => result?.revoked
        ? rows?.filter(row => row.id !== connectionId)
        : rows?.map(row => row.id === connectionId ? { ...row, companies: row.companies?.filter(item => result?.companyIds.includes(item.id)) } : row));
      return client.invalidateQueries({ queryKey: ["mcp-connections"] });
    },
  });
  return <div className="mx-auto max-w-xl space-y-4 py-10">
    <h1 className="text-xl font-semibold">{t("assistantConnections.title")}</h1>
    <p className="text-sm text-muted-foreground">{t("assistantConnections.description")}</p>
    {(connectionsView.kind === "loading" || connectionsView.kind === "reconnecting") && <p role="status" className="text-sm text-muted-foreground">{t("assistantConnections.loading")}</p>}
    {connectionsView.kind === "error" && <TranslatedErrorState error={connectionsView.error} message={t("assistantConnections.loadError")} retryLabel={t("assistantConnections.retry")} onRetry={connectionsView.retry} retrying={connectionsView.isFetching} />}
    {revoke.error && <p role="alert" className="text-sm text-destructive">{t("assistantConnections.revokeError")}</p>}
    {removeCompany.error && <p role="alert" className="text-sm text-destructive">{t("assistantConnections.removeError")}</p>}
    {active?.length === 0 && <p className="text-sm">{t("assistantConnections.empty")}</p>}
    {active?.map((connection) => {
      // Older servers do not report the list; fall back to the connection's one organization.
      const authorized = connection.companies ?? [{ id: connection.companyId, name: connection.companyName, issuePrefix: connection.companyPrefix ?? null }];
      return <Card key={connection.id} className="block space-y-2 p-4">
        <h2 className="font-medium"><Identity name={connectionName(connection)} avatarUrl={connection.user?.image} initials={deriveInitials(connection.user?.name ?? "You")} /></h2>
        <div className="space-y-1">
          <p className="text-sm text-muted-foreground">{t("assistantConnections.organizations")}</p>
          <ul className="space-y-1" aria-label={t("assistantConnections.organizations")}>
            {authorized.map(item => <li key={item.id} className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 break-words">{item.name}</span>
              <Button variant="outline" size="sm" className="max-sm:min-h-11" disabled={removeCompany.isPending || revoke.isPending}
                aria-label={t("assistantConnections.removeLabel", { company: item.name })}
                onClick={() => setPendingRemoval({ connectionId: connection.id, companyId: item.id, companyName: item.name, last: authorized.length === 1 })}>{t("assistantConnections.remove")}</Button>
            </li>)}
          </ul>
        </div>
        {connection.agent && <p className="text-sm">{t("assistantConnections.worksAs")} <Link className="underline" to={`/${connection.companyPrefix ?? connection.companyId}/agents/${connection.agent.id}/runtime`}>{connection.agent.name}</Link>{connection.user ? ` · ${t("assistantConnections.authorizedBy", { name: connection.user.name })}` : ""}</p>}
        <p className="text-sm">{connection.scopes.includes("paperclip:agent") ? t("assistantConnections.agentConnection") : connection.scopes.includes("paperclip:write") ? t("assistantConnections.readWrite") : t("assistantConnections.readOnly")}</p>
        {connection.scopes.includes("paperclip:configure") && <p className="text-sm">{t("assistantConnections.configure")}</p>}
        <Button variant="outline" className="text-destructive hover:text-destructive max-sm:min-h-11" disabled={revoke.isPending || removeCompany.isPending}
          onClick={() => setPendingRevoke({ connectionId: connection.id, name: connectionName(connection) })}>{t("assistantConnections.revoke")}</Button>
      </Card>;
    })}
    <AlertDialog open={pendingRemoval !== null} onOpenChange={open => { if (!open) setPendingRemoval(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("assistantConnections.removeTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {pendingRemoval?.last
              ? t("assistantConnections.removeLastDescription", { company: pendingRemoval.companyName })
              : t("assistantConnections.removeDescription", { company: pendingRemoval?.companyName ?? "" })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("assistantConnections.cancel")}</AlertDialogCancel>
          <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={() => { if (pendingRemoval) removeCompany.mutate({ connectionId: pendingRemoval.connectionId, companyId: pendingRemoval.companyId }); setPendingRemoval(null); }}>
            {pendingRemoval?.last ? t("assistantConnections.removeLastConfirm") : t("assistantConnections.removeConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={pendingRevoke !== null} onOpenChange={open => { if (!open) setPendingRevoke(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("assistantConnections.revokeTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("assistantConnections.revokeDescription", { name: pendingRevoke?.name ?? "" })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("assistantConnections.cancel")}</AlertDialogCancel>
          <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={() => { if (pendingRevoke) revoke.mutate(pendingRevoke.connectionId); setPendingRevoke(null); }}>
            {t("assistantConnections.revokeConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <Link className="text-sm underline" to="/">{t("assistantConnections.back")}</Link>
  </div>;
}
