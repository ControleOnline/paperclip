import { normalizeName, type GitHubConnectorConfig } from "./config.js";
import { repositoryMatches } from "./routing.js";
import type { ExternalTask } from "./types.js";

/**
 * Design/UX gate for tasks without a screen (ControleOnline/paperclip#268,
 * governance agents-brain-community#520).
 *
 * Design-first sends every new task to Design/UX until it carries
 * agent:design-ux:prototype-accepted. A task with no UI (API, MCP, SDK,
 * backend, infra, governance) only went there to get that label with the note
 * "sem tela", and Design/UX is the last admission stage, so those tasks waited
 * behind every other stage. When the plugin admits a task it now classifies it
 * deterministically. A task without UI gets the decision label
 * agent:design-ux:not-applicable. The label satisfies the design gate, and it
 * neither routes nor moves a column.
 *
 * Fail-safe: anything ambiguous needs UI. A UI signal always beats a no-UI
 * signal. A design label already on the issue means Design/UX is involved, so
 * the classifier stays out.
 */
export const DESIGN_NOT_APPLICABLE_LABEL = "agent:design-ux:not-applicable";
/**
 * paperclip#454 (reverses #270): flow labels are English only. The Portuguese
 * name is a deviation: it still satisfies the gate while the issues are
 * migrated (normalize.ts reads it as the English label and the engine writes
 * the fix back), and it is never applied again.
 */
export const LEGACY_DESIGN_NOT_APPLICABLE_LABEL = "agent:design-ux:design-nao-aplicavel";

export interface DesignPolicy {
  /** Off: no classification, no label; only a label someone added counts. */
  enabled: boolean;
  label: string;
  /** "owner/repo" globs (see repositoryMatches) of repositories without UI. */
  notApplicableRepositories: string[];
  /** Labels that mean no UI (backend, api, mcp, infra, governance). */
  notApplicableLabels: string[];
  /** Title markers that mean no UI, matched as given (lower case), e.g. "[governanca]". */
  notApplicableTitleMarkers: string[];
  /** Repository globs with UI: always need the prototype. */
  uiRepositories: string[];
  /** Labels that mean UI: always need the prototype. */
  uiLabels: string[];
  /** Whole words in the title that mean UI. */
  uiTitleWords: string[];
}

export const DEFAULT_DESIGN_POLICY: DesignPolicy = {
  enabled: true,
  label: DESIGN_NOT_APPLICABLE_LABEL,
  notApplicableRepositories: [
    "*/api-*", "*/*-api", "*/mcp-*", "*/*-mcp", "*/*-sdk", "*/*-sdk-*", "*/php-*", "*/sped-*",
    "*/ops-*", "*/agents-brain-community", "*/agents-mcp",
  ],
  notApplicableLabels: ["backend", "api", "mcp", "infra", "infrastructure", "governanca", "governance", "deps", "dependencies", "ci"],
  notApplicableTitleMarkers: ["[governanca]", "[governance]", "[infra]", "[backend]", "[api]", "[mcp]", "deps:", "bump:", "chore(deps)"],
  uiRepositories: ["*/ui-*", "*/app-*", "*/*-app", "*/wp-*", "*/react-native-*"],
  uiLabels: ["ui", "ux", "frontend", "front-end", "design", "tela", "layout", "agent:design-ux", "agent:design", "agent:ux"],
  uiTitleWords: ["ui", "ux", "tela", "telas", "layout", "frontend", "front-end", "screen", "pagina", "página", "dashboard", "painel", "botao", "botão", "css", "visual", "design", "mobile", "formulario", "formulário", "modal", "menu"],
};

export type DesignClass = "not_applicable" | "required";

export interface DesignDecision {
  value: DesignClass;
  /** Why, for the issue comment and the logs. */
  reason: string;
}

const lower = (values: string[]) => values.map((v) => normalizeName(v)).filter(Boolean);

export function parseDesignPolicy(value: unknown): DesignPolicy {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const list = (key: keyof DesignPolicy, fallback: string[]): string[] => {
    const v = raw[key];
    return Array.isArray(v) ? lower(v.filter((x): x is string => typeof x === "string")) : lower(fallback);
  };
  const configured = typeof raw.label === "string" && raw.label.trim() ? normalizeName(raw.label) : DEFAULT_DESIGN_POLICY.label;
  const label = configured === LEGACY_DESIGN_NOT_APPLICABLE_LABEL ? DESIGN_NOT_APPLICABLE_LABEL : configured;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_DESIGN_POLICY.enabled,
    label,
    notApplicableRepositories: list("notApplicableRepositories", DEFAULT_DESIGN_POLICY.notApplicableRepositories),
    notApplicableLabels: list("notApplicableLabels", DEFAULT_DESIGN_POLICY.notApplicableLabels),
    notApplicableTitleMarkers: list("notApplicableTitleMarkers", DEFAULT_DESIGN_POLICY.notApplicableTitleMarkers),
    uiRepositories: list("uiRepositories", DEFAULT_DESIGN_POLICY.uiRepositories),
    uiLabels: list("uiLabels", DEFAULT_DESIGN_POLICY.uiLabels),
    uiTitleWords: list("uiTitleWords", DEFAULT_DESIGN_POLICY.uiTitleWords),
  };
}

export function designPolicyOf(config: Pick<GitHubConnectorConfig, "design">): DesignPolicy {
  return config.design ?? DEFAULT_DESIGN_POLICY;
}

/** Design labels that show Design/UX is (or was) on the task: the classifier stays out. */
function designEngaged(labels: string[], policy: DesignPolicy): string | null {
  return labels.find((l) => l !== policy.label && l !== LEGACY_DESIGN_NOT_APPLICABLE_LABEL && /^agent:(design-ux|design|ux)(:|$)/.test(l)) ?? null;
}

function titleWords(title: string): Set<string> {
  return new Set(normalizeName(title).split(/[^\p{L}\p{N}-]+/u).filter(Boolean));
}

/**
 * Deterministic: the same repository, labels and title give the same answer.
 * Evaluated in this order:
 *   1. a design label already present: required (Design/UX decides);
 *   2. a UI signal (repository, label, title word): required;
 *   3. a no-UI signal (repository, label, title marker): not applicable;
 *   4. otherwise ambiguous: required (fail-safe).
 */
export function classifyDesign(task: Pick<ExternalTask, "labels" | "title"> & { envelope: { repository: string } }, policy: DesignPolicy): DesignDecision {
  const labels = task.labels.map((l) => normalizeName(l));
  if (labels.includes(policy.label) || labels.includes(LEGACY_DESIGN_NOT_APPLICABLE_LABEL)) return { value: "not_applicable", reason: `label ${policy.label}` };
  const engaged = designEngaged(labels, policy);
  if (engaged) return { value: "required", reason: `design label ${engaged}` };
  const repository = task.envelope.repository ?? "";
  const uiRepo = policy.uiRepositories.find((g) => repositoryMatches(g, repository));
  if (uiRepo) return { value: "required", reason: `UI repository ${uiRepo}` };
  const uiLabel = labels.find((l) => policy.uiLabels.includes(l));
  if (uiLabel) return { value: "required", reason: `UI label ${uiLabel}` };
  const words = titleWords(task.title ?? "");
  const uiWord = policy.uiTitleWords.find((w) => words.has(w));
  if (uiWord) return { value: "required", reason: `UI word "${uiWord}" in the title` };
  const naRepo = policy.notApplicableRepositories.find((g) => repositoryMatches(g, repository));
  if (naRepo) return { value: "not_applicable", reason: `repository without UI (${naRepo})` };
  const naLabel = labels.find((l) => policy.notApplicableLabels.includes(l));
  if (naLabel) return { value: "not_applicable", reason: `label ${naLabel}` };
  const title = normalizeName(task.title ?? "");
  const marker = policy.notApplicableTitleMarkers.find((m) => title.includes(m));
  if (marker) return { value: "not_applicable", reason: `title marker "${marker}"` };
  return { value: "required", reason: "ambiguous: UI assumed (fail-safe)" };
}

/** True when the plugin should add the not-applicable label to this task now. */
export function shouldLabelNotApplicable(task: Pick<ExternalTask, "labels" | "title"> & { envelope: { repository: string; issueState?: string } }, policy: DesignPolicy): DesignDecision | null {
  if (!policy.enabled) return null;
  if (task.envelope.issueState === "closed") return null;
  if (task.labels.map((l) => normalizeName(l)).includes(policy.label)) return null;
  const decision = classifyDesign(task, policy);
  return decision.value === "not_applicable" ? decision : null;
}

/** The task with the not-applicable label added locally (routing before the GitHub write lands). */
export function withDesignLabel<T extends Pick<ExternalTask, "labels">>(task: T, policy: DesignPolicy): T {
  return task.labels.includes(policy.label) ? task : { ...task, labels: [...task.labels, policy.label] };
}

/**
 * The delivery gates as labels (agents-brain-community#318/#520). The design gate
 * passes with agent:design-ux:accepted (#632) or with not-applicable, and a
 * rejection blocks it. The flow (QA → Security → DevOps RC → In Review/Deploy,
 * which are human) is unchanged: this is the check, not a column move.
 */
export interface DeliveryGates {
  design: boolean;
  developerDone: boolean;
  qaAccepted: boolean;
  securityAccepted: boolean;
  /** Every gate before the DevOps RC / human In Review is satisfied. */
  readyForStaging: boolean;
  missing: string[];
}

export function designGateSatisfied(labels: string[], policy: DesignPolicy = DEFAULT_DESIGN_POLICY): boolean {
  const set = new Set(labels.map((l) => normalizeName(l)));
  const rejected = set.has("agent:design-ux:prototype-rejected") || set.has("agent:design:prototype-rejected") || set.has("agent:ux:prototype-rejected");
  if (rejected) return false;
  return set.has(policy.label) || set.has(LEGACY_DESIGN_NOT_APPLICABLE_LABEL)
    || set.has("agent:design-ux:prototype-accepted")
    || (set.has("agent:design:prototype-accepted") && set.has("agent:ux:prototype-accepted"));
}

/** Design/UX's approval of the implemented screen (agents-brain-community#632). */
export const DESIGN_RELEASE_ACCEPTED_LABEL = "agent:design-ux:accepted";

/**
 * The design gate before an RC (agents-brain-community#632/#647). The accepted
 * prototype only releases the Developer; a screen task enters an RC or staging
 * only after Design/UX accepts the implemented screen (agent:design-ux:accepted).
 * A task without UI passes with not-applicable. A rejection (prototype or
 * implemented screen) blocks it. Same rule as the CTO staging promotion script.
 */
export function designReleaseGateSatisfied(labels: string[], policy: DesignPolicy = DEFAULT_DESIGN_POLICY): boolean {
  const set = new Set(labels.map((l) => normalizeName(l)));
  const rejected = set.has("agent:design-ux:prototype-rejected") || set.has("agent:design:prototype-rejected")
    || set.has("agent:ux:prototype-rejected") || set.has("agent:design-ux:rejected");
  if (rejected) return false;
  return set.has(policy.label) || set.has(LEGACY_DESIGN_NOT_APPLICABLE_LABEL) || set.has(DESIGN_RELEASE_ACCEPTED_LABEL);
}

export function deliveryGates(labels: string[], policy: DesignPolicy = DEFAULT_DESIGN_POLICY): DeliveryGates {
  const set = new Set(labels.map((l) => normalizeName(l)));
  const gates = {
    design: designReleaseGateSatisfied(labels, policy),
    developerDone: set.has("agent:developer:done"),
    qaAccepted: set.has("agent:qa:accepted"),
    securityAccepted: set.has("agent:security:accepted"),
  };
  const names: Record<keyof typeof gates, string> = {
    design: `${DESIGN_RELEASE_ACCEPTED_LABEL} | ${policy.label}`,
    developerDone: "agent:developer:done",
    qaAccepted: "agent:qa:accepted",
    securityAccepted: "agent:security:accepted",
  };
  const missing = (Object.keys(gates) as Array<keyof typeof gates>).filter((k) => !gates[k]).map((k) => names[k]);
  return { ...gates, readyForStaging: missing.length === 0, missing };
}
