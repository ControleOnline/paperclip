export const PROVIDER_KEY = "github_issues";

/**
 * What an external state means to the connector: "active" opens or activates
 * the task, "reopen" starts a new round of a finished one, "terminal" is a
 * closed issue, and "idle" changes nothing.
 */
export type StateCategory = "active" | "reopen" | "idle" | "terminal";

export type SyncMode = "import_only" | "export_only" | "bidirectional" | "observer" | "disabled";

export type RunMode = "paperclip_controlled" | "symphony_compatible" | "external_observer";

export type LinkStatus = "pending" | "healthy" | "conflict" | "error" | "paused" | "unlinked";

export type ReopenPolicy = "reopen" | "follow_up";
/** pointer: the issue only points at the GitHub issue. full: it copies the body and comments. */
export type ImportBody = "pointer" | "full";

export type RoutingRuleKind =
  | "comment_command"
  | "label"
  | "agent_label"
  | "delivery_gates"
  | "release_hold"
  | "project_column"
  | "state"
  | "user_mapping"
  | "repository"
  | "default_route"
  | "triage_fallback";

export type ErrorCategory =
  | "provider_auth"
  | "provider_rate_limited"
  | "provider_request"
  | "provider_status"
  | "provider_payload"
  | "cursor_invalid"
  | "webhook_signature"
  | "config_invalid";

export interface ExternalActor {
  providerKey: string;
  externalUserId: string;
  displayName: string;
  mappedUserId: string | null;
  mappedAgentId: string | null;
  isConnectorServiceAccount: boolean;
  /** A GitHub App or other bot account; its comments never reopen or wake. */
  isBot?: boolean;
}

export interface ExternalTaskRef {
  externalId: string;
  externalKey: string | null;
  state: string | null;
}

export interface GitHubEnvelope {
  host: string;
  repository: string;
  number: number;
  nodeId: string | null;
  issueState: "open" | "closed";
  stateReason: string | null;
  projectColumn: string | null;
  projectItemId: string | null;
  milestone: string | null;
  stateMapped: boolean;
  /** paperclip#385: "owner/repo#n" of the sub-issue parent, when there is one. */
  parentKey?: string | null;
  /** paperclip#454: Portuguese flow labels found on the issue (read as English, corrected on GitHub). */
  portugueseLabels?: string[];
}

export interface ExternalTask {
  providerKey: string;
  externalId: string;
  externalKey: string | null;
  title: string;
  description: string | null;
  state: { name: string; category: StateCategory };
  priority: number | null;
  assignees: ExternalActor[];
  labels: string[];
  blockedBy: ExternalTaskRef[];
  url: string | null;
  branchName: string | null;
  dueAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  revision: string | null;
  envelope: GitHubEnvelope;
}

export interface ExternalComment {
  externalCommentId: string;
  actor: ExternalActor;
  /** GitHub author_association, upper case; null when the provider has none. */
  authorAssociation?: string | null;
  body: string;
  url: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ConflictEntry {
  id: string;
  kind: "field" | "deletion" | "closure" | "routing" | "policy";
  field: string | null;
  baseValue: string | null;
  externalValue: string | null;
  paperclipValue: string | null;
  detectedAt: string;
  status: "open" | "resolved" | "dismissed";
  resolution: string | null;
}

export interface BaseSnapshot {
  title: string;
  descriptionHash: string;
  paperclipDescriptionHash: string;
  stateName: string;
  stateCategory: StateCategory;
  paperclipStatus: string;
}

export interface HandoffEntry {
  issueId: string;
  endedAt: string;
  cause: string;
}

export interface TaskLink {
  id: string;
  providerKey: string;
  connectorInstanceId: string;
  companyId: string;
  projectId: string | null;
  goalId: string | null;
  issueId: string;
  handoffHistory: HandoffEntry[];
  externalWorkspaceId: string | null;
  externalProjectId: string | null;
  externalTaskId: string;
  externalKey: string | null;
  externalUrl: string | null;
  repository: string;
  number: number;
  originSide: "paperclip" | "external" | "manual_link";
  syncMode: SyncMode;
  runMode: RunMode;
  fieldPolicy: Record<string, "external" | "paperclip" | "shared">;
  baseSnapshot: BaseSnapshot;
  lastExternalRevision: string | null;
  lastPaperclipFingerprint: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  lastReconcileAt: string | null;
  lastWakeAt: string | null;
  /** Fingerprint of the GitHub side at the last dispatch wake; dispatch skips an unchanged task (#275). */
  lastDispatchFingerprint?: string | null;
  /** #595: the release column (normalized) this card was last routed from; cleared when it leaves. */
  deployRouted?: string | null;
  /** paperclip#348: issue id already returned once from a finished round left in Working with no stage label. */
  strandedReopened?: string | null;
  /** paperclip#348 class (a): when a blocked task on a Ready/Working card was last returned to todo (ISO). */
  blockedReactivatedAt?: string | null;
  /** paperclip#385: sub-issue total for which the parent already returned to todo once all were closed. */
  packageDoneAt?: string | null;
  /** paperclip#318: when the plugin saw the task enter done/in_review (ISO); null once it leaves. */
  finishedAt?: string | null;
  expectedExternalState: string | null;
  status: LinkStatus;
  statusBeforePause: LinkStatus | null;
  /**
   * Set while a person owns the task (#190): who held it, since when and the
   * issue status the orchestrator had. Optional so links stored before it load.
   */
  humanRelease?: { login: string; at: string; column: string | null; previousStatus: string } | null;
  /** The column the orchestrator itself moved the issue to, and the humans assigned at that move (#190). */
  agentHandOn?: { column: string; humans: string[] } | null;
  /** Human assignees seen at the last inbound pass, normalized; the hand-on snapshots them (#190). */
  seenHumans?: string[] | null;
  statusDetail: string | null;
  routing: { ruleKind: RoutingRuleKind; agentId: string; fingerprint: string };
  importedCommentIds: string[];
  /**
   * Comments by people (no echo of the plugin, no bot, no shared agent
   * credential) imported so far. The dispatch fingerprint counts these, not
   * importedCommentIds, so the plugin's own notes never re-wake (abc#630).
   */
  humanCommentCount?: number;
  /** Labels and GitHub assignees at the last inbound pass, hashed; no column (abc#630). */
  signalFingerprint?: string | null;
  outboundKeys: string[];
  conflicts: ConflictEntry[];
  transitions: Array<{ at: string; from: LinkStatus; to: LinkStatus; cause: string }>;
}

export interface SyncError {
  category: ErrorCategory;
  message: string;
  at: string;
}

export interface ConnectorHealth {
  connectorInstanceId: string;
  lastWebhookAt: string | null;
  lastPollAt: string | null;
  lastReconcileAt: string | null;
  webhookVerified: boolean;
  queueDepth: number;
  retryCount: number;
  conflictCount: number;
  lastError: SyncError | null;
  status: "healthy" | "degraded" | "error" | "paused";
  pollCursor: string | null;
  reconcileCursor: number;
  warnings: string[];
  errors: SyncError[];
  /** paperclip#162: start of the last clean agent:manager marking pass. */
  managerMarkCursor?: string | null;
  /** #595: last Deploy batch wake per agent (fingerprint of the card set woken). */
  deployBatches?: Record<string, { fingerprint: string; leadIssueId?: string; issueIds: string[]; wokenAt: string }>;
  /**
   * paperclip#435: GitHub spent by the connector between the last two syncs
   * (per resource and per operation) and the remaining GitHub reported, with
   * any refusal backoff still running.
   */
  githubUsage?: {
    since: string;
    at: string;
    resources: Record<string, { limit: number | null; remaining: number | null; resetAt: number | null; blockedUntil: string | null }>;
    byResource: Record<string, { requests: number; cost: number; refused: number }>;
    byOperation: Record<string, { requests: number; cost: number; refused: number }>;
  };
}
