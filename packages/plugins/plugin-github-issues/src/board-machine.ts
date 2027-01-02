import { DEFAULT_STALL_MINUTES, normalizeName } from "./config.js";
import {
  DEFAULT_DESIGN_POLICY,
  DESIGN_RELEASE_ACCEPTED_LABEL,
  designGateSatisfied,
  designReleaseGateSatisfied,
  shouldLabelNotApplicable,
  type DesignPolicy,
} from "./design.js";
import {
  DATABASE_REJECTED_LABEL,
  DATABASE_STAGE_LABEL,
  databaseReviewPending,
  databaseStageView,
  stagesAfterDatabase,
} from "./database-review.js";
import { developerDelivered, repositoryMatches } from "./routing.js";

/**
 * paperclip#348: the board as ONE pure, deterministic decision.
 *
 * Owner's model (2026-12-26): "column + repository + labels -> worker ->
 * execute". decideBoard() reads the whole board (every project item, its
 * labels, the linked Paperclip task) plus the configuration in force and
 * returns, per item, one atomic transition: the label-owner change, the column
 * move and the assignment always travel together. It performs no I/O and never
 * reads the clock: `now` comes in the state. Applying the decision is a
 * separate, idempotent layer (applyDecision() is the in-memory reference used
 * by the simulation and by the shadow comparison in the sync).
 *
 * Every rule of the issue's "Regras do Luiz" section has a stable ruleId
 * (BOARD_RULES). Where the running plugin differs from a rule, this module
 * implements the rule: the issue text is the source.
 */

export const BOARD_RULES = {
  "R01-board-is-the-metric": "Paperclip andando = board do GitHub andando Ready -> Working -> In Review; métrica interna nunca é resultado.",
  "R02-one-execution-per-issue": "Uma execução por issue; falha reabre a mesma, nunca duplica.",
  "R03-plugin-assigns-working-is-not-a-queue": "Só o plugin atribui/pega; Working não é fila: atribuído aguardando fica Ready; Working só no início real, label + coluna juntos.",
  "R04-handon-moves-to-working-except-devops": "Hand-on de todo worker exceto DevOps move para Working, independente da coluna anterior (sem capturar task humana, Backlog, Blocked ou coluna humana).",
  "R05-working-stays-until-in-review": "Uma vez Working, fica Working até In Review; nunca volta a Ready entre gates.",
  "R06-pipeline-rejection-returns-to-developer": "Pipeline Design/UX -> Developer -> DBA (só com mudança de banco) -> QA -> Security -> DevOps; rejeição volta ao Developer limpando gates seguintes.",
  "R07-gates-complete-wake-devops-handoff-in-review": "Gates completos acordam o DevOps na mesma rodada; hand-off do DevOps move para In Review. DevOps não trabalha Ready/Working; monitor só depois do Deploy.",
  "R08-ceiling-counts-whole-working-column": "Teto de execuções simultâneas do Paperclip configurável (padrão 5): conta execuções de agente (task viva em Working ou reservada em Ready), nunca cards sem execução; fila de prioridade separada fora do teto, uma execução por vez, SysAdmin > Manager > CTO (o Manager só quando o SysAdmin não executa, o CTO só quando nenhum dos dois executa; o SysAdmin sempre entra) (paperclip#451); Deploy e card de pessoa sem agente (R15) fora do teto; estacionado em monitor futuro não ocupa teto nem fila; abaixo do teto com Ready elegível, repõe.",
  "R09-priority-governance-blocks-backlog-groups": "Prioridade SysAdmin > CTO > DevOps; governança Ready antes de tudo exceto servidor fora/crítico; blocos por módulo; Backlog promovido por grupo só quando Ready limpar.",
  "R10-human-columns-untouchable-in-review-frozen": "Backlog, Blocked e coluna humana intocáveis pelos automáticos (única exceção: a task parada da R19 entra em Blocked); In Review nunca é reroteado para agente operacional nem volta a Ready.",
  "R11-publication-rule-from-config": "Publicação: regra temporária (In Review de hora em hora sem aprovação humana até Ready + Backlog promovido zerarem), depois aprovação humana + Deploy domingo 09:00; a regra vigente vem da configuração, com expiração explícita.",
  "R12-deploy-only-devops-production-to-done": "Deploy só DevOps; plugin não captura Deploy para agente operacional; produção -> Done.",
  "R13-quota-stops-without-fallback": "Cota estourada: Developer/DevOps/CTO param sem fallback e retomam a mesma execução; SysAdmin usa a cadeia de reserva dele; retry não duplica.",
  "R14-new-issue-in-backlog-autoadd-never-resets": "Issue nova nasce em Backlog; auto-add nunca reseta coluna de item existente.",
  "R15-human-working-stop-and-notify": "Task humana em Working capturada pelo Paperclip: parar e avisar o dono.",
  "R16-org-app-only-personal-login-flagged": "Agente só com GitHub App da organização; login pessoal é desvio detectável.",
  "R19-stalled-task-to-blocked": "Task em in_progress, in_review ou blocked, de qualquer papel, sem run vivo e sem atividade real (run, comentário, troca de status/label; escrita do próprio plugin não conta) há mais de stallMinutes (config, padrão 120) vai de Ready/Working para Blocked, com motivo nos dois lados, e libera a vaga; card que só espera a RC do DevOps (gates completos) não ocupa vaga no Working (paperclip#362).",
  "R18-in-review-without-gates-returns-to-stage": "In Review é só homologação com gate completo: card aberto em In Review sem produção, sem RC congelada, com gates incompletos e label de estágio volta para Working com o agente do estágio (gate vale para todos, inclusive entrega de pessoa).",
  "R17-stage-in-review-stays-working": "Zero Working -> Ready: task de estágio (QA, Security, Developer...) em in_review fora do DevOps, esperando CI ou serviço externo num monitor futuro, é tratada como in_progress com monitor: fica em Working e ocupa a vaga até In Review.",
} as const;

export type RuleId = keyof typeof BOARD_RULES;

/** Normalized project column names the machine knows. */
export const BOARD_COLUMNS = {
  backlog: "backlog",
  ready: "ready",
  working: "working",
  inReview: "in review",
  deploy: "deploy",
  deployHlg: "deploy hlg",
  blocked: "blocked",
  done: "done",
} as const;

const DEPLOY_COLUMNS = new Set<string>([BOARD_COLUMNS.deploy, BOARD_COLUMNS.deployHlg]);
const PRODUCTION_LABEL = "agent:devops:production";
const DEVOPS_DONE_LABEL = "agent:devops:done";
const RC_LABEL = /^rc\//;
const PIPELINE = ["design-ux", "developer", "dba", "qa", "security"] as const;
const ROLE_ALIASES: Record<string, string> = { design: "design-ux", ux: "design-ux", "design/ux": "design-ux", designux: "design-ux" };
/** Rejections that send the task back to the Developer (R06), and the gate labels each one clears. */
const REJECTIONS: Record<string, string> = {
  [DATABASE_REJECTED_LABEL]: "dba",
  "agent:qa:rejected": "qa",
  "agent:security:rejected": "security",
  "agent:design-ux:rejected": "design-ux",
};
// Built on call: design.js sits in an import cycle with routing.js, so its
// bindings are not read while this module initializes.
const gatesAfterDeveloper = () => ["agent:developer:done", "agent:qa:accepted", "agent:security:accepted", DESIGN_RELEASE_ACCEPTED_LABEL];
const own = (record: Record<string, string>, key: string): string | undefined => (Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined);
const PROTOTYPE_REJECTED = ["agent:design-ux:prototype-rejected", "agent:design:prototype-rejected", "agent:ux:prototype-rejected"];
const LIVE = new Set(["todo", "in_progress"]);
/** paperclip#451: statuses where the agent execution is over (or never began). */
const ENDED = new Set(["done", "cancelled", "backlog"]);
/** paperclip#385: columns where a parent counts as admitted (its backlog children may join it). */
const ADMITTED_PARENT_COLUMNS = new Set<string>(["ready", "working", "in review"]);
const REOPENABLE = new Set(["backlog", "blocked", "done", "cancelled", "in_review"]);

export type TaskStatus = "backlog" | "todo" | "in_progress" | "in_review" | "blocked" | "done" | "cancelled";

export interface BoardTask {
  /** The one Paperclip execution linked to the issue (R02). */
  id: string;
  status: TaskStatus;
  /** Role key of the assigned agent (developer, qa, devops, ...); null = nobody. */
  assigneeRole: string | null;
  /** A person holds the Paperclip task: the machine never reassigns it. */
  humanOwned?: boolean;
  /** A live execution/checkout run. */
  activeRun: boolean;
  /** ISO time of the next scheduled monitor check, if any. */
  monitorAt: string | null;
  /**
   * agents-brain-community#678: the orchestrator holds the task's execution
   * (executionBlocker, e.g. legacy_execution_requires_reconciliation): it
   * cannot run until a person resolves the recovery action.
   */
  held?: boolean;
  /**
   * paperclip#362: ISO time of the task's last real activity (run, comment,
   * status or label change; never the plugin's own writes). Absent = unknown:
   * the task is never judged stalled.
   */
  lastActivityAt?: string | null;
}

export interface BoardItem {
  repository: string;
  number: number;
  title?: string;
  state: "open" | "closed";
  /** Normalized project column; null = not seen on the board. */
  column: string | null;
  /**
   * true/false = the read proved the item is (not) on the project; null or
   * absent = unknown (partial read). Only `false` lets auto-add act (R14).
   */
  inProject?: boolean | null;
  labels: string[];
  /** GitHub assignees that are people (not the App, not agent logins). */
  humanAssignees?: string[];
  /** Package / module block key (R09); defaults to the repository. */
  block?: string | null;
  /** GitHub login that performed the last agent write on the issue (R16). */
  agentActorLogin?: string | null;
  /** paperclip#385: "owner/repo#n" of the sub-issue parent, when there is one. */
  parentKey?: string | null;
  task: BoardTask | null;
}

export interface BoardState {
  /** ISO time of the read: the only clock the machine sees. */
  now: string;
  items: BoardItem[];
  /** Last publication batch (R11). */
  lastPublicationAt?: string | null;
  /** Roles whose model quota is exhausted right now (R13). */
  quotaExhaustedRoles?: string[];
}

export type PublicationMode = "hourly-until-empty" | "human-approval-sunday-0900";

export interface PublicationRule {
  mode: PublicationMode;
  /** Explicit expiry of the temporary hourly rule (ISO); null = until the queue empties. */
  expiresAt: string | null;
  intervalMinutes: number;
  /** Label that carries the human approval in the Sunday mode. */
  approvalLabel: string;
  /** Owner's time zone for the Sunday 09:00 window (minutes from UTC; -180 = BRT). */
  timezoneOffsetMinutes: number;
}

export interface BoardConfig {
  /** Simultaneous tasks (R08). Infinity = no cap. */
  maxWorking: number;
  /** Worker priority, highest first (R09). */
  rolePriority: string[];
  /** Roles outside the ceiling (R08). */
  outsideCeilingRoles: string[];
  /**
   * paperclip#451: the priority lane outside the ceiling, highest first. One
   * execution at a time: a role runs only when no role of the lane executes;
   * the first role (SysAdmin) is never held by the lane.
   */
  priorityLane: string[];
  /** Governance repositories (owner/repo globs) admitted before everything but critical (R09). */
  governanceRepositories: string[];
  /** Labels that mean "server down / critical": admitted before governance (R09). */
  criticalLabels: string[];
  /** Repository rules: the first owner of an issue of that repository. Exact before wildcard. */
  repositoryOwners: Array<{ match: string; role: string }>;
  /** First owner when nothing else picks one. */
  defaultRole: string;
  /** Columns no automatic touches (R10); Backlog and Blocked always included. */
  humanColumns: string[];
  publication: PublicationRule;
  backlogPromotion: { enabled: boolean };
  /** GitHub App logins of the organization (R16). A "[bot]" login always passes. */
  appLogins: string[];
  design: DesignPolicy;
  /** paperclip#362 (R19): minutes without real activity before a live task goes to Blocked. 0 = off. */
  stallMinutes: number;
}

export const DEFAULT_PUBLICATION: PublicationRule = {
  mode: "hourly-until-empty",
  expiresAt: null,
  intervalMinutes: 60,
  approvalLabel: "deploy:aprovado",
  timezoneOffsetMinutes: -180,
};

export function boardConfig(overrides: Partial<BoardConfig> = {}): BoardConfig {
  return {
    maxWorking: 5,
    rolePriority: ["sysadmin", "cto", "devops"],
    outsideCeilingRoles: ["sysadmin"],
    priorityLane: ["sysadmin", "manager", "cto"],
    governanceRepositories: [],
    criticalLabels: ["server-down", "critical", "incident"], // paperclip#454: English only
    repositoryOwners: [],
    defaultRole: "developer",
    humanColumns: [],
    backlogPromotion: { enabled: false },
    appLogins: [],
    design: DEFAULT_DESIGN_POLICY,
    stallMinutes: DEFAULT_STALL_MINUTES,
    ...overrides,
    publication: { ...DEFAULT_PUBLICATION, ...(overrides.publication ?? {}) },
  };
}

/** Raw `boardMachine` block of the plugin config: only the publication rule is read today. */
export function parsePublicationRule(raw: unknown): PublicationRule {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const mode = input.mode === "human-approval-sunday-0900" ? "human-approval-sunday-0900" : "hourly-until-empty";
  const expiresAt = typeof input.expiresAt === "string" && !Number.isNaN(Date.parse(input.expiresAt)) ? input.expiresAt : null;
  const interval = typeof input.intervalMinutes === "number" && input.intervalMinutes >= 5 ? Math.floor(input.intervalMinutes) : DEFAULT_PUBLICATION.intervalMinutes;
  const approvalLabel = typeof input.approvalLabel === "string" && input.approvalLabel.trim() ? normalizeName(input.approvalLabel) : DEFAULT_PUBLICATION.approvalLabel;
  const tz = typeof input.timezoneOffsetMinutes === "number" && Number.isFinite(input.timezoneOffsetMinutes) ? input.timezoneOffsetMinutes : DEFAULT_PUBLICATION.timezoneOffsetMinutes;
  return { mode, expiresAt, intervalMinutes: interval, approvalLabel, timezoneOffsetMinutes: tz };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type BoardAction =
  | { kind: "assign"; role: string; createTask: boolean; ruleId: RuleId }
  | { kind: "handOn"; role: string; from: string | null; to: string; ruleId: RuleId }
  | { kind: "handOff"; from: string | null; to: string | null; toRole: string | null; stopExecution?: boolean; notifyOwner?: boolean; ruleId: RuleId }
  | { kind: "wake"; role: string; ruleId: RuleId }
  | { kind: "moveColumn"; from: string | null; to: string; ruleId: RuleId }
  | { kind: "addLabel"; label: string; ruleId: RuleId }
  | { kind: "removeLabel"; label: string; ruleId: RuleId }
  | { kind: "publish"; role: string; batch: string; ruleId: RuleId }
  | { kind: "none"; reason: string; ruleId: RuleId | null };

export type BoardActionKind = BoardAction["kind"];

/** One atomic transition of one item: owner label + column + assignment together. */
export interface BoardTransition {
  key: string;
  repository: string;
  number: number;
  /** Short name of the transition (admit, handOn, gatesToDevops, ...). */
  name: string;
  actions: BoardAction[];
  ruleIds: RuleId[];
}

export interface BoardFlag {
  key: string;
  ruleId: RuleId;
  message: string;
}

export interface BoardSummary {
  /** R01: counts read from the GitHub columns only, never from task status. */
  columns: Record<string, number>;
  occupancy: number;
  maxWorking: number;
  eligibleReady: number;
  admitted: number;
  published: number;
  promoted: number;
  publication: { mode: PublicationMode; active: PublicationMode; due: boolean; reason: string };
}

export interface BoardDecision {
  transitions: BoardTransition[];
  flags: BoardFlag[];
  summary: BoardSummary;
}

// ---------------------------------------------------------------------------
// Pure helpers (shared with the sync engine)
// ---------------------------------------------------------------------------

export function itemKey(item: Pick<BoardItem, "repository" | "number">): string {
  return `${normalizeName(item.repository)}#${item.number}`;
}

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/** A todo parked on a future monitor waits: it is not live work (#203, paperclip#348). */
export function parkedOnMonitor(status: string, monitorAt: Date | string | null | undefined, nowMs: number): boolean {
  const at = toMs(monitorAt);
  return status === "todo" && at !== null && at > nowMs;
}

/**
 * R17: a task an agent left in_review on its own stage, waiting on a future
 * monitor with no run (e.g. QA waiting for CI). paperclip#414: outside DevOps
 * it is in_progress with a monitor: the card stays in Working and keeps its
 * slot (R05), it never goes back to Ready. DevOps is excluded by the caller.
 */
export function parkedInReview(
  task: Pick<BoardTask, "status" | "monitorAt" | "activeRun" | "humanOwned"> & Partial<Pick<BoardTask, "assigneeRole">>,
  nowMs: number,
  labels?: Iterable<string>,
): boolean {
  const at = toMs(task.monitorAt);
  if (!(task.status === "in_review" && !task.activeRun && !task.humanOwned && at !== null && at > nowMs)) return false;
  // paperclip#423: "on its own stage" only. A stage label of another role is a
  // pending hand-off (e.g. Developer done, QA full): the card stays in Working.
  if (labels) {
    const stages = stageRoles(labels);
    if (stages.length > 0 && !stages.includes(task.assigneeRole ?? "")) return false;
  }
  return true;
}

/** Role key of a stage label name: legacy Design/UX names fold into design-ux. */
export function roleKey(name: string): string {
  const key = normalizeName(name).replace(/^@/, "");
  return own(ROLE_ALIASES, key) ?? key;
}

/** Stage labels (agent:<role>, no decision suffix) as role keys. */
export function stageRoles(labels: Iterable<string>): string[] {
  const roles: string[] = [];
  for (const raw of labels) {
    const label = normalizeName(raw);
    if (!label.startsWith("agent:")) continue;
    const name = label.slice("agent:".length);
    if (!name || name.includes(":")) continue;
    const role = roleKey(name);
    if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

export function stageLabel(role: string): string {
  return `agent:${role}`;
}

/** Every delivery gate accepted (same definition as routing.deliveryGatesReady, on labels). */
export function gatesComplete(labels: Iterable<string>, policy: DesignPolicy = DEFAULT_DESIGN_POLICY): boolean {
  const list = [...labels].map(normalizeName);
  const set = new Set(list);
  return !databaseReviewPending(list) && designReleaseGateSatisfied(list, policy) && developerDelivered(list) && set.has("agent:qa:accepted") && set.has("agent:security:accepted");
}

const GATE_REVIEW_ROLES = new Set(["qa", "security", "dba", "design-ux"]);

/** R18: the card's stage is a gate review, so an agent may review a person's delivery. */
export function gateReviewOfPerson(item: { labels: string[] }): boolean {
  const stages = stageRoles(item.labels.map(normalizeName));
  return stages.length > 0 && stages.every((r) => GATE_REVIEW_ROLES.has(r));
}

/** R18: an open In Review card that is not homologation (no gates, no frozen RC, no production). */
export function inReviewWithoutGates(item: { state: string; labels: string[] }, config: BoardConfig): boolean {
  if (item.state !== "open") return false;
  const labels = item.labels.map(normalizeName);
  if (labels.includes(PRODUCTION_LABEL)) return false;
  if (labels.some((l) => RC_LABEL.test(l))) return false;
  return !gatesComplete(labels, config.design);
}

function isHumanColumn(column: string | null, config: BoardConfig): boolean {
  if (!column) return false;
  return column === BOARD_COLUMNS.backlog || column === BOARD_COLUMNS.blocked || config.humanColumns.map(normalizeName).includes(column);
}

// ---------------------------------------------------------------------------
// Owner: column + repository + labels -> worker
// ---------------------------------------------------------------------------

export interface OwnerDecision {
  role: string | null;
  ruleIds: RuleId[];
  reason: string;
  /** Labels the transition clears together with the owner change. */
  clear: string[];
  /** Label the transition adds (design not applicable on admission, R06). */
  add: string[];
}

// Memo of the deterministic design classifier per policy object: the same
// repository, title and labels always give the same answer, and a 2,000+ item
// simulation asks it thousands of times. Not state: a cache of a pure function.
const designMemo = new WeakMap<DesignPolicy, Map<string, string | null>>();

function designNotApplicableLabel(labels: string[], title: string, repository: string, policy: DesignPolicy): string | null {
  let memo = designMemo.get(policy);
  if (!memo) {
    memo = new Map();
    designMemo.set(policy, memo);
  }
  const key = `${repository}\u0000${title}\u0000${[...labels].sort().join(",")}`;
  if (memo.has(key)) return memo.get(key)!;
  const value = shouldLabelNotApplicable({ labels, title, envelope: { repository } }, policy) ? policy.label : null;
  if (memo.size >= 20_000) memo.clear();
  memo.set(key, value);
  return value;
}

/**
 * The worker the labels and the repository name (R06, R07, R09). Never looks at
 * who holds the task now: the state's labels are the source.
 */
export function ownerOf(item: Pick<BoardItem, "repository" | "labels" | "title" | "state">, config: BoardConfig): OwnerDecision {
  // paperclip#416: while a database review is due, the DBA stands between the
  // Developer and QA; `labels` is the issue as the pipeline must read it.
  const actual = item.labels.map(normalizeName);
  const labels = databaseStageView(actual);
  const set = new Set(labels);
  const stages = stageRoles(labels);
  const decision = (role: string | null, ruleIds: RuleId[], reason: string, clear: string[] = [], add: string[] = []): OwnerDecision => ({ role, ruleIds, reason, clear, add });
  if (item.state === "closed") return decision(null, ["R12-deploy-only-devops-production-to-done"], "issue closed");
  // R09: SysAdmin > CTO stage labels win over every pipeline decision.
  for (const role of config.rolePriority) {
    if (role === "devops") continue;
    if (stages.includes(role)) return decision(role, ["R09-priority-governance-blocks-backlog-groups"], `stage label agent:${role}`);
  }
  // R06: a rejection goes back to the Developer and clears every later gate.
  const rejection = labels.find((l) => own(REJECTIONS, l) !== undefined);
  if (rejection) {
    const rejecter = own(REJECTIONS, rejection)!;
    const clear = [rejection, stageLabel(rejecter), ...gatesAfterDeveloper(), stageLabel("devops")].filter((l) => set.has(l));
    // The DBA still has to see the corrected change: agent:dba waits behind the Developer.
    const again = rejecter === "dba" ? [DATABASE_STAGE_LABEL] : [];
    return decision("developer", ["R06-pipeline-rejection-returns-to-developer"], `${rejection}: back to the Developer`, clear.filter((l) => !again.includes(l)), again);
  }
  if (PROTOTYPE_REJECTED.some((l) => set.has(l))) {
    return decision("design-ux", ["R06-pipeline-rejection-returns-to-developer"], "prototype rejected: Design/UX redoes it");
  }
  const complete = gatesComplete(actual, config.design);
  if (complete) {
    // R07: gates complete -> DevOps; once DevOps is done the card belongs to In Review.
    if (set.has(DEVOPS_DONE_LABEL)) return decision(null, ["R07-gates-complete-wake-devops-handoff-in-review"], "gates complete and agent:devops:done: homologation");
    return decision("devops", ["R07-gates-complete-wake-devops-handoff-in-review"], "every delivery gate accepted");
  }
  // R07: DevOps does not work Ready/Working without the gates: its stage label is cleared.
  // Later stages held by a database review leave the issue together with it.
  const strayDevops = stages.includes("devops") ? [stageLabel("devops")] : stages.includes("dba") ? stagesAfterDatabase(actual) : [];
  const pipelineStages = stages.filter((r) => r !== "devops");
  const notApplicable = designNotApplicableLabel(labels, item.title ?? "", item.repository, config.design);
  const designOk = designGateSatisfied(labels, config.design) || notApplicable !== null;
  if (pipelineStages.length > 0) {
    // Several stage labels: the latest pipeline stage is the live one (stale lower labels lose).
    const ordered = [...pipelineStages].sort((a, b) => stageOrder(b) - stageOrder(a) || a.localeCompare(b));
    let role = ordered[0]!;
    // Design-first: a Developer label before an accepted prototype waits for Design/UX.
    if (role === "developer" && !designOk && !set.has("agent:developer:done")) role = "design-ux";
    return decision(role, strayDevops.length ? ["R06-pipeline-rejection-returns-to-developer", "R07-gates-complete-wake-devops-handoff-in-review"] : ["R06-pipeline-rejection-returns-to-developer"], `stage label agent:${role}`, strayDevops);
  }
  const extraRules: RuleId[] = strayDevops.length ? ["R07-gates-complete-wake-devops-handoff-in-review"] : [];
  // Design/UX approves the implemented screen once QA and Security accepted (#647).
  if (developerDelivered([...set]) && set.has("agent:qa:accepted") && set.has("agent:security:accepted") && !designReleaseGateSatisfied(labels, config.design)) {
    return decision("design-ux", ["R06-pipeline-rejection-returns-to-developer", ...extraRules], "QA and Security accepted: Design/UX approves the implemented screen", strayDevops);
  }
  // Repository rule: the first owner only (no delivery progress yet).
  const progressed = set.has("agent:developer:done") || set.has("agent:qa:accepted") || set.has("agent:security:accepted");
  if (!progressed) {
    const rule = [...config.repositoryOwners]
      .sort((a, b) => Number(a.match.includes("*")) - Number(b.match.includes("*")))
      .find((r) => repositoryMatches(r.match, item.repository));
    if (rule) return decision(roleKey(rule.role), ["R06-pipeline-rejection-returns-to-developer", ...extraRules], `repository rule ${rule.match}`, strayDevops);
  }
  // R06: the next stage of the pipeline the gates still miss.
  const add = notApplicable ? [notApplicable] : [];
  const rules: RuleId[] = ["R06-pipeline-rejection-returns-to-developer", ...extraRules];
  if (!designOk) return decision("design-ux", rules, "design-first: no accepted prototype", strayDevops);
  if (!developerDelivered([...set])) return decision(progressed ? "developer" : roleKey(config.defaultRole), rules, "developer gate missing", strayDevops, add);
  if (!set.has("agent:qa:accepted")) return decision("qa", rules, "QA gate missing", strayDevops, add);
  return decision("security", rules, "Security gate missing", strayDevops, add);
}

function stageOrder(role: string): number {
  const index = (PIPELINE as readonly string[]).indexOf(role);
  return index === -1 ? -1 : index;
}

// ---------------------------------------------------------------------------
// Ceiling (R08)
// ---------------------------------------------------------------------------

interface ItemView {
  item: BoardItem;
  key: string;
  column: string | null;
  open: boolean;
  /** Computed on first use: most of a 2,000+ item board (Backlog, Done) never needs it. */
  readonly owner: OwnerDecision;
  parked: boolean;
  /** paperclip#414 (R17): a stage task in_review on a future monitor in Working: stays, holds its slot. */
  waitingInReview: boolean;
  humanWorking: boolean;
  nowMs: number;
}

function view(item: BoardItem, config: BoardConfig, nowMs: number): ItemView {
  const column = item.column ? normalizeName(item.column) : null;
  const task = item.task;
  // R07: DevOps never parks on a monitor before Deploy; its monitor does not exempt it.
  const devopsBeforeDeploy = task?.assigneeRole === "devops" && !DEPLOY_COLUMNS.has(column ?? "");
  // paperclip#414 (R17): in Working, a stage task in_review on a future monitor
  // (waiting for CI) is in_progress with a monitor, not parked: it keeps the
  // card and its slot (R05). Elsewhere (Ready) it still neither queues nor counts.
  const inReviewWait = !!task && !devopsBeforeDeploy && parkedInReview(task, nowMs, item.labels);
  const waitingInReview = inReviewWait && column === BOARD_COLUMNS.working;
  const parked = !!task && !devopsBeforeDeploy && (parkedOnMonitor(task.status, task.monitorAt, nowMs) || (inReviewWait && !waitingInReview));
  // R18: a gate review (QA, Security, DBA, Design/UX) of a person's delivery is
  // not a capture of the person's card; the person keeps the code.
  const humanWorking = column === BOARD_COLUMNS.working && (item.humanAssignees?.length ?? 0) > 0 && !gateReviewOfPerson(item);
  let owner: OwnerDecision | null = null;
  return {
    item,
    key: itemKey(item),
    column,
    open: item.state === "open",
    get owner() {
      owner ??= ownerOf(item, config);
      return owner;
    },
    parked,
    waitingInReview,
    humanWorking,
    nowMs,
  };
}

/**
 * R08: whether the item holds one of the simultaneous slots. The whole
 * Working column counts (manual/person cards, done-but-not-moved, in_progress
 * between gates), plus a Ready card already given to a worker (reserved:
 * assigned waiting stays Ready, R03). Not counted: a task parked on a future
 * monitor, a Ready task held by a recovery action (#678), a SysAdmin task,
 * anything outside Ready/Working (Deploy included).
 */
function occupiesSlot(v: ItemView, config: BoardConfig): boolean {
  if (!v.open) return false;
  const task = v.item.task;
  if (task && outsideCeiling(task.assigneeRole, config)) return false;
  if (v.parked) return false;
  if (awaitingRc(v)) return false;
  // paperclip#348 (29/12 20:35): a person works this Working card and no agent
  // runs it (R15). The ceiling counts agent executions; three cards a person
  // created and moved to Working held admission at 4/5 with one agent working.
  if (v.humanWorking && (!task || task.humanOwned || !task.assigneeRole || !(LIVE.has(task.status) || task.activeRun))) return false;
  // paperclip#451 (Luiz, 02/01): the ceiling counts Paperclip executions, not
  // cards. A Working card with no live agent task (a manual move, a finished
  // round waiting for its move) is not an execution.
  if (v.column === BOARD_COLUMNS.working) return !!task && !!task.assigneeRole && (task.activeRun || !ENDED.has(task.status));
  if (v.column === BOARD_COLUMNS.ready) {
    if (!task || !LIVE.has(task.status)) return false;
    // Gates complete: DevOps homologates in place without a slot (R07).
    if (task.assigneeRole === "devops" || v.owner.role === "devops") return false;
    // agents-brain-community#678: a task held by a recovery action cannot run,
    // so it reserves nothing; three such CTO todos froze admission at 3/5.
    if (task.held) return false;
    // paperclip#348 (29/12): a todo left with no agent (a label hand-off held
    // by the ceiling unassigns it) cannot run, so it reserves nothing. Counting
    // it made the held hand-off hold itself: occupancy 6/5 with 2 cards in Working.
    if (!task.assigneeRole) return false;
    return true;
  }
  return false;
}

/** paperclip#451: roles outside the ceiling: the listed ones and the priority lane. */
export function outsideCeiling(role: string | null | undefined, config: BoardConfig): boolean {
  if (!role) return false;
  const key = roleKey(role);
  return config.outsideCeilingRoles.map(roleKey).includes(key) || config.priorityLane.map(roleKey).includes(key);
}

/** paperclip#451: whether the role belongs to the priority lane but is not its head (held while the lane executes). */
export function laneHeldRole(role: string | null | undefined, config: BoardConfig): boolean {
  if (!role) return false;
  const lane = config.priorityLane.map(roleKey);
  const index = lane.indexOf(roleKey(role));
  return index > 0;
}

/**
 * paperclip#451: a role of the priority lane executes now (a live task in
 * Ready/Working, not parked on a monitor nor held by a recovery action).
 * `exceptKey` leaves one card out (the card being decided).
 */
export function laneExecuting(state: BoardState, config: BoardConfig, exceptKey: string | null = null): boolean {
  const nowMs = Date.parse(state.now);
  const lane = config.priorityLane.map(roleKey);
  return state.items.some((item) => {
    if (exceptKey && itemKey(item) === exceptKey) return false;
    const v = view(item, config, nowMs);
    return laneView(v, lane);
  });
}

function laneView(v: ItemView, lane: string[]): boolean {
  const task = v.item.task;
  if (!v.open || !task || !task.assigneeRole || !lane.includes(roleKey(task.assigneeRole))) return false;
  if (v.column !== BOARD_COLUMNS.ready && v.column !== BOARD_COLUMNS.working) return false;
  if (v.parked || task.held || task.humanOwned) return false;
  return LIVE.has(task.status) || task.activeRun;
}

/**
 * paperclip#362 (point 3, R19): every gate accepted, the card only waits for
 * the DevOps RC. Ready already left it out (R07); Working counted it, so cards
 * waiting for the next RC held the ceiling. A non-DevOps run still counts.
 */
function awaitingRc(v: ItemView): boolean {
  if (v.column !== BOARD_COLUMNS.working || v.owner.role !== "devops") return false;
  const task = v.item.task;
  return !task || task.assigneeRole === "devops" || !task.activeRun;
}

/** paperclip#362 (R19): statuses a stalled task can hold. */
const STALL_STATUSES = new Set(["in_progress", "in_review", "blocked"]);

/**
 * paperclip#362 (R19): a live task with no live run and no real activity for
 * longer than stallMinutes. A task parked on a future monitor waits for it;
 * an unknown last activity is never stalled.
 */
export function stalled(task: BoardTask | null, config: Pick<BoardConfig, "stallMinutes">, nowMs: number): boolean {
  if (!task || !STALL_STATUSES.has(task.status) || task.activeRun || task.humanOwned) return false;
  if (!(config.stallMinutes > 0)) return false;
  const last = toMs(task.lastActivityAt ?? null);
  if (last === null) return false;
  const monitor = toMs(task.monitorAt);
  if (monitor !== null && monitor > nowMs) return false;
  return nowMs - last > config.stallMinutes * 60_000;
}

/** R08 occupancy of a whole state, exported for the invariants and the shadow log. */
export function occupancy(state: BoardState, config: BoardConfig): number {
  const nowMs = Date.parse(state.now);
  return state.items.reduce((n, item) => n + (occupiesSlot(view(item, config, nowMs), config) ? 1 : 0), 0);
}

/** A Ready card the admission may give to a worker now (R08/R09/R13). */
function eligibleForAdmission(v: ItemView, quota: Set<string>): boolean {
  if (!v.open || v.column !== BOARD_COLUMNS.ready || v.item.inProject === false) return false;
  const task = v.item.task;
  if (task && (LIVE.has(task.status) || task.humanOwned || task.activeRun)) return false;
  // R04: a card a person owns is never captured, whatever its column. R18 /
  // CON-1866: a gate review (qa, security, dba, design-ux) of the person's
  // delivery is agent work; the agent reviews, it does not take the code over.
  if ((v.item.humanAssignees?.length ?? 0) > 0 && !gateReviewOfPerson(v.item)) return false;
  if (v.parked) return false;
  const role = v.owner.role;
  if (!role || role === "devops") return false;
  if (quota.has(role) && role !== "sysadmin") return false;
  return true;
}

export function eligibleReady(state: BoardState, config: BoardConfig): number {
  const nowMs = Date.parse(state.now);
  const quota = new Set(state.quotaExhaustedRoles ?? []);
  return state.items.reduce((n, item) => n + (eligibleForAdmission(view(item, config, nowMs), quota) ? 1 : 0), 0);
}

// ---------------------------------------------------------------------------
// Publication (R11)
// ---------------------------------------------------------------------------

function publicationStatus(state: BoardState, config: BoardConfig, counts: Record<string, number>, nowMs: number): BoardSummary["publication"] {
  const rule = config.publication;
  const last = toMs(state.lastPublicationAt ?? null);
  const pipelineEmpty = (counts[BOARD_COLUMNS.ready] ?? 0) === 0 && (counts[BOARD_COLUMNS.working] ?? 0) === 0 && (counts[BOARD_COLUMNS.inReview] ?? 0) === 0;
  const expiry = toMs(rule.expiresAt);
  let active: PublicationMode = rule.mode;
  let reason = rule.mode === "hourly-until-empty" ? "temporary hourly rule in force" : "human approval + Sunday 09:00";
  if (rule.mode === "hourly-until-empty") {
    if (expiry !== null && nowMs >= expiry) {
      active = "human-approval-sunday-0900";
      reason = `temporary hourly rule expired at ${rule.expiresAt}`;
    } else if (pipelineEmpty) {
      // "until Ready + promoted Backlog are empty": the last In Review card is
      // published before the rule ends, so nothing is stranded by the switch.
      active = "human-approval-sunday-0900";
      reason = "temporary hourly rule ended: Ready, Working and In Review are empty";
    }
  }
  if (active === "hourly-until-empty") {
    const due = last === null || nowMs - last >= rule.intervalMinutes * 60_000;
    return { mode: rule.mode, active, due, reason: due ? `${reason}: batch due` : `${reason}: next batch at ${new Date((last ?? 0) + rule.intervalMinutes * 60_000).toISOString()}` };
  }
  const local = new Date(nowMs + rule.timezoneOffsetMinutes * 60_000);
  const inWindow = local.getUTCDay() === 0 && local.getUTCHours() === 9;
  const windowStart = nowMs - (local.getUTCMinutes() * 60_000 + local.getUTCSeconds() * 1000 + local.getUTCMilliseconds());
  const alreadyThisWindow = last !== null && last >= windowStart;
  return { mode: rule.mode, active, due: inWindow && !alreadyThisWindow, reason: inWindow ? `${reason}: window open` : `${reason}: outside the window` };
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

function uniqueRules(actions: BoardAction[], extra: RuleId[] = []): RuleId[] {
  const out: RuleId[] = [];
  for (const id of [...extra, ...actions.map((a) => a.ruleId)]) if (id && !out.includes(id)) out.push(id);
  return out;
}

function transition(v: ItemView, name: string, actions: BoardAction[], extra: RuleId[] = []): BoardTransition {
  return { key: v.key, repository: v.item.repository, number: v.item.number, name, actions, ruleIds: uniqueRules(actions, extra) };
}

function none(v: ItemView, reason: string, ruleId: RuleId | null): BoardTransition {
  return transition(v, "none", [{ kind: "none", reason, ruleId }]);
}

/** Owner label changes that travel with an assignment (R03: label + column + assignment together). */
function labelActions(v: ItemView, role: string, ruleId: RuleId): BoardAction[] {
  const labels = new Set(v.item.labels.map(normalizeName));
  const actions: BoardAction[] = [];
  for (const label of v.owner.clear) if (labels.has(label)) actions.push({ kind: "removeLabel", label, ruleId });
  for (const label of v.owner.add) if (!labels.has(label)) actions.push({ kind: "addLabel", label, ruleId });
  const stage = stageLabel(role);
  const hasStage = labels.has(stage) && !v.owner.clear.includes(stage);
  if (!hasStage) actions.push({ kind: "addLabel", label: stage, ruleId });
  return actions;
}

/**
 * Give the item to `role`: one atomic transition with the owner label, the
 * assignment (reusing the one execution, R02) and the wake. The column is not
 * touched here; the caller adds a move when the rule needs one.
 */
function assignTransition(v: ItemView, name: string, role: string, ruleId: RuleId, quota: Set<string>, extra: RuleId[] = []): BoardTransition {
  if (quota.has(role) && role !== "sysadmin") {
    return none(v, `quota exhausted for ${role}: waits for the same execution, no fallback`, "R13-quota-stops-without-fallback");
  }
  const actions: BoardAction[] = [
    ...labelActions(v, role, ruleId),
    { kind: "assign", role, createTask: v.item.task === null, ruleId: v.item.task === null ? ruleId : "R02-one-execution-per-issue" },
    { kind: "wake", role, ruleId },
  ];
  // The rules that named the owner travel with the transition.
  return transition(v, name, actions, [...extra, ...v.owner.ruleIds]);
}

/**
 * Roles that work a delivery after production (agents-brain-community#685):
 * the documenters (technical-documenter, functional-documenter, ...) and the
 * Manager, who closes the documentation. They work the card in Done.
 */
export function isDocumentationRole(role: string | null): boolean {
  if (!role) return false;
  const key = roleKey(role);
  return key === "manager" || /(^|-)documenter$/.test(key);
}

/** Per-item rules; null = the item waits for the admission pass (an eligible Ready card). */
function decideItem(v: ItemView, config: BoardConfig, quota: Set<string>): BoardTransition | null {
  const { item, column } = v;
  const task = item.task;
  const labels = new Set(item.labels.map(normalizeName));

  // Closed issues: production lands in Done (R12); nothing else moves.
  if (!v.open) {
    if (labels.has(PRODUCTION_LABEL) && column && column !== BOARD_COLUMNS.done && !isHumanColumn(column, config)) {
      return transition(v, "productionToDone", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.done, ruleId: "R12-deploy-only-devops-production-to-done" }]);
    }
    return none(v, "issue closed", null);
  }

  // R14: an open issue proven absent from the project is born in Backlog; an
  // unknown read never resets anything (the >2000-item pagination incident).
  if (!column) {
    if (item.inProject === false) {
      return transition(v, "autoAddBacklog", [{ kind: "moveColumn", from: null, to: BOARD_COLUMNS.backlog, ruleId: "R14-new-issue-in-backlog-autoadd-never-resets" }]);
    }
    return none(v, "project column unknown: never reset", "R14-new-issue-in-backlog-autoadd-never-resets");
  }

  // R10: human columns are untouchable (promotion is decided later, by group).
  if (isHumanColumn(column, config)) return none(v, `${column} is a human column`, "R10-human-columns-untouchable-in-review-frozen");

  // R12 (agents-brain-community#685): a card already published to production
  // that was handed to In Review before the R12 x R04 fix (the documenter
  // path) is not waiting for publication: it lands in Done, never re-published.
  if (column === BOARD_COLUMNS.inReview && labels.has(PRODUCTION_LABEL)) {
    return transition(v, "productionToDone", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.done, ruleId: "R12-deploy-only-devops-production-to-done" }]);
  }

  // R18 (agents-brain-community#697): In Review is homologation of a complete
  // gate. An open card parked there without gates, RC or production, carrying a
  // pipeline stage label, is pending work: it goes back to Working with the
  // stage agent. A person's delivery goes through the same gates; the agent
  // reviews, it does not take the person's code over.
  if (column === BOARD_COLUMNS.inReview && inReviewWithoutGates(item, config)) {
    const stage = stageRoles(item.labels.map(normalizeName)).find((r) => r !== "devops" && r !== "sysadmin" && r !== "cto" && !isDocumentationRole(r));
    if (stage) {
      // paperclip#348 (CON-1558, 01/01): idle, the card goes back to Ready, not
      // straight to Working. With Working at the ceiling the hand-on was held
      // (R08) and seven ungated cards sat in In Review for hours; from Ready the
      // admission pass assigns the stage agent when a slot frees (R03/R08).
      if (!task?.activeRun) {
        return transition(v, "inReviewWithoutGatesToReady", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.ready, ruleId: "R18-in-review-without-gates-returns-to-stage" }]);
      }
      // paperclip#348 (CON-1858): the stage agent took the card (import or
      // wake): the card leaves In Review for Working in the same hand-on.
      if (task.assigneeRole === stage) return transition(v, "inReviewWithoutGatesToStage", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.working, ruleId: "R18-in-review-without-gates-returns-to-stage" }]);
      return none(v, "a run is active: one execution per issue", "R02-one-execution-per-issue");
    }
  }

  // R10/R11: In Review only waits for the publication rule (decided later).
  if (column === BOARD_COLUMNS.inReview) return none(v, "In Review waits for the publication rule", "R10-human-columns-untouchable-in-review-frozen");

  // R12: Deploy belongs to DevOps; never captured by an operational agent.
  if (DEPLOY_COLUMNS.has(column)) {
    if (task?.humanOwned) return none(v, "a person holds the task", "R12-deploy-only-devops-production-to-done");
    if (task && task.assigneeRole === "devops") {
      if (task.activeRun) return none(v, "DevOps publishing", "R12-deploy-only-devops-production-to-done");
      if (quota.has("devops")) return none(v, "quota exhausted for devops", "R13-quota-stops-without-fallback");
      // Open and still in Deploy: the publication is not done, the same execution resumes (R02).
      if (!LIVE.has(task.status)) {
        return transition(v, "deployToDevops", [
          { kind: "assign", role: "devops", createTask: false, ruleId: "R02-one-execution-per-issue" },
          { kind: "wake", role: "devops", ruleId: "R12-deploy-only-devops-production-to-done" },
        ]);
      }
      return transition(v, "wakeDeploy", [{ kind: "wake", role: "devops", ruleId: "R12-deploy-only-devops-production-to-done" }]);
    }
    if (task?.activeRun) return none(v, "another run is active: one execution per issue", "R02-one-execution-per-issue");
    if (quota.has("devops")) return none(v, "quota exhausted for devops", "R13-quota-stops-without-fallback");
    return transition(v, "deployToDevops", [
      { kind: "assign", role: "devops", createTask: task === null, ruleId: "R12-deploy-only-devops-production-to-done" },
      { kind: "wake", role: "devops", ruleId: "R12-deploy-only-devops-production-to-done" },
    ]);
  }

  // R15: a person works the card in Working: the agent stops and the owner is told.
  if (v.humanWorking) {
    if (task && !task.humanOwned && (LIVE.has(task.status) || task.activeRun)) {
      return transition(v, "releaseToHuman", [{ kind: "handOff", from: column, to: null, toRole: null, stopExecution: true, notifyOwner: true, ruleId: "R15-human-working-stop-and-notify" }]);
    }
    return none(v, "a person works this card", "R15-human-working-stop-and-notify");
  }
  if (task?.humanOwned) return none(v, "a person holds the Paperclip task", "R15-human-working-stop-and-notify");
  // R04: no hand-on or assignment ever captures a card a person owns.
  if ((item.humanAssignees?.length ?? 0) > 0 && !gateReviewOfPerson(item)) return none(v, "a person owns this card", "R04-handon-moves-to-working-except-devops");

  // R12: production published -> Done, even before the issue closes. A finished,
  // idle task on an open issue labelled agent:devops:production is not homologation.
  // agents-brain-community#685: documentation happens in Done (owner rule,
  // 2026-12-28), so a documenter or the Manager holding the task (running or
  // waiting) never keeps a published card in Ready/Working: it goes to Done
  // and takes no Working slot.
  const production = labels.has(PRODUCTION_LABEL);
  const documenting = isDocumentationRole(task?.assigneeRole ?? null);
  const published = production && (!task || documenting || (!task.activeRun && task.status === "done"));
  if (published && (column === BOARD_COLUMNS.working || column === BOARD_COLUMNS.ready)) {
    return transition(v, "productionToDone", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.done, ruleId: "R12-deploy-only-devops-production-to-done" }]);
  }

  // #356 / R07: a finished task whose open issue waits in a frozen RC belongs to In Review.
  // A frozen RC with every gate accepted and nothing running is homologation
  // too (release hold, agents-brain-community#538), not new work for DevOps.
  const frozenRc = item.labels.some((l) => RC_LABEL.test(normalizeName(l))) && !labels.has(PRODUCTION_LABEL);
  // paperclip#421: a task nobody holds (todo, no assignee) never keeps a
  // homologated card in Working: ui-ppc#207 sat there with rc/1.0.150-rc.1 and
  // every gate accepted while CON-1877 waited unassigned.
  const unheld = !task || !LIVE.has(task.status) || !task.assigneeRole;
  // paperclip#429: DevOps holding the task (building or homologating the RC,
  // running or not) does not keep the card in Working either: api-platform-products#26
  // sat there with rc/1.0.32-rc.1 and every gate until production sent it
  // Working -> Done, skipping In Review. Only the column moves; DevOps keeps
  // the task (handOff without stopExecution). A holder of another stage still blocks.
  const devopsHeld = !!task && task.assigneeRole === "devops" && (LIVE.has(task.status) || task.activeRun);
  const homologation = frozenRc && (
    (!task?.activeRun && (task?.status === "done" || (gatesComplete(item.labels, config.design) && unheld)))
    || (devopsHeld && gatesComplete(item.labels, config.design))
  );
  if (homologation && (column === BOARD_COLUMNS.working || column === BOARD_COLUMNS.ready || column === BOARD_COLUMNS.done)) {
    return transition(v, "rcToInReview", [{ kind: "handOff", from: column, to: BOARD_COLUMNS.inReview, toRole: null, ruleId: "R07-gates-complete-wake-devops-handoff-in-review" }]);
  }

  if (column === BOARD_COLUMNS.done) {
    // R12 over R04 (agents-brain-community#685): a card published to production
    // never leaves Done; the documenter working the open issue stays there.
    if (production) return none(v, "published to production: documentation runs in Done", "R12-deploy-only-devops-production-to-done");
    // R04: a worker (not DevOps) running an open issue left in Done moves it to Working.
    if (task && task.status === "in_progress" && task.activeRun && task.assigneeRole && task.assigneeRole !== "devops") {
      return transition(v, "handOn", [
        { kind: "handOn", role: task.assigneeRole, from: column, to: BOARD_COLUMNS.working, ruleId: "R04-handon-moves-to-working-except-devops" },
        ...(task.assigneeRole === v.owner.role ? labelActions(v, task.assigneeRole, "R03-plugin-assigns-working-is-not-a-queue") : []),
      ]);
    }
    // agents-brain-community#697 (29/12): an issue reopened in Done with a
    // pipeline stage label and no production is pending work. Left in Done it
    // never reaches admission (four ungated cards reopened for QA sat there).
    const pendingStage = stageRoles(item.labels.map(normalizeName)).some((r) => r !== "devops");
    if (pendingStage && !(task && (LIVE.has(task.status) || task.activeRun))) {
      return transition(v, "reopenedToReady", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.ready, ruleId: "R03-plugin-assigns-working-is-not-a-queue" }]);
    }
    return none(v, "Done", null);
  }

  if (column !== BOARD_COLUMNS.ready && column !== BOARD_COLUMNS.working) return none(v, `column ${column} is not driven by the machine`, null);

  // paperclip#362 (R19, owner's order over R10): a live task with no run and
  // no real activity for longer than stallMinutes goes to Blocked and frees
  // its slot, whatever the role. A card that only waits for the DevOps RC
  // (gates complete) is not stalled: it holds no slot and enters the next RC.
  if (v.owner.role !== "devops" && !(v.owner.role === null && v.owner.ruleIds.includes("R07-gates-complete-wake-devops-handoff-in-review"))
    && stalled(task, config, v.nowMs)) {
    return transition(v, "stalledToBlocked", [{ kind: "moveColumn", from: column, to: BOARD_COLUMNS.blocked, ruleId: "R19-stalled-task-to-blocked" }]);
  }

  // R07: gates complete -> DevOps homologates now; DevOps finished -> In Review.
  if (v.owner.ruleIds.includes("R07-gates-complete-wake-devops-handoff-in-review") && v.owner.role === null) {
    if (task?.activeRun) return none(v, "a run is still active: hand-off after it ends", "R02-one-execution-per-issue");
    return transition(v, "devopsToInReview", [{ kind: "handOff", from: column, to: BOARD_COLUMNS.inReview, toRole: null, ruleId: "R07-gates-complete-wake-devops-handoff-in-review" }]);
  }
  if (v.owner.role === "devops") {
    if (task && task.assigneeRole === "devops") {
      if (task.status === "done" && !task.activeRun) {
        return transition(v, "devopsToInReview", [{ kind: "handOff", from: column, to: BOARD_COLUMNS.inReview, toRole: null, ruleId: "R07-gates-complete-wake-devops-handoff-in-review" }]);
      }
      if (task.activeRun) return none(v, "DevOps homologating", "R07-gates-complete-wake-devops-handoff-in-review");
      if (!LIVE.has(task.status)) return assignTransition(v, "gatesToDevops", "devops", "R07-gates-complete-wake-devops-handoff-in-review", quota);
      if (quota.has("devops")) return none(v, "quota exhausted for devops", "R13-quota-stops-without-fallback");
      return transition(v, "wakeDevops", [{ kind: "wake", role: "devops", ruleId: "R07-gates-complete-wake-devops-handoff-in-review" }]);
    }
    if (task?.activeRun) return none(v, "another run is active: one execution per issue", "R02-one-execution-per-issue");
    return assignTransition(v, "gatesToDevops", "devops", "R07-gates-complete-wake-devops-handoff-in-review", quota);
  }

  const role = v.owner.role;
  if (!role) return none(v, v.owner.reason, v.owner.ruleIds[0] ?? null);

  if (column === BOARD_COLUMNS.ready) {
    if (!task || !LIVE.has(task.status)) return null; // admission pass (R08/R09)
    if (task.status === "in_progress" && task.activeRun) {
      // R03/R04: the real start moves the card, with the owner label, to Working.
      if (task.assigneeRole === "devops") return none(v, "DevOps never hands a card on to Working", "R07-gates-complete-wake-devops-handoff-in-review");
      const runner = task.assigneeRole ?? role;
      // A runner that is no longer the labels' owner (labels swapped mid-run)
      // moves the card but never puts its old stage label back.
      return transition(v, "handOn", [
        { kind: "handOn", role: runner, from: column, to: BOARD_COLUMNS.working, ruleId: "R04-handon-moves-to-working-except-devops" },
        ...(runner === role ? labelActions(v, runner, "R03-plugin-assigns-working-is-not-a-queue") : []),
      ]);
    }
    if (v.parked) return none(v, "parked on a future monitor: no slot, no queue", "R08-ceiling-counts-whole-working-column");
    if (task.activeRun) return none(v, "a run is active: one execution per issue", "R02-one-execution-per-issue");
    if (task.assigneeRole !== role) return assignTransition(v, "labelHandoff", role, "R03-plugin-assigns-working-is-not-a-queue", quota);
    if (quota.has(role) && role !== "sysadmin") return none(v, `quota exhausted for ${role}`, "R13-quota-stops-without-fallback");
    return transition(v, "wakeReserved", [{ kind: "wake", role, ruleId: "R03-plugin-assigns-working-is-not-a-queue" }]);
  }

  // Working (R05): the card stays here until In Review, whoever owns it next.
  if (!task) return assignTransition(v, "workingWithoutTask", role, "R02-one-execution-per-issue", quota, ["R05-working-stays-until-in-review"]);
  if (task.activeRun) {
    if (task.assigneeRole === "devops") return none(v, "DevOps run without the gates: re-routed when it ends", "R07-gates-complete-wake-devops-handoff-in-review");
    return none(v, "work running", "R05-working-stays-until-in-review");
  }
  // paperclip#414 (R17): a stage task waiting in_review on its monitor (CI)
  // stays in Working with its execution; never Working -> Ready (R05).
  if (v.waitingInReview) return none(v, "stage task waiting on its monitor: stays Working, holds its slot", "R17-stage-in-review-stays-working");
  if (v.parked) return none(v, "parked on a future monitor: no slot", "R08-ceiling-counts-whole-working-column");
  const sameOwner = task.assigneeRole === role;
  const pendingLabels = labelActions(v, role, "R05-working-stays-until-in-review").length > 0;
  if (sameOwner && task.status === "todo" && !pendingLabels) {
    if (quota.has(role) && role !== "sysadmin") return none(v, `quota exhausted for ${role}`, "R13-quota-stops-without-fallback");
    return transition(v, "wakeWorking", [{ kind: "wake", role, ruleId: "R05-working-stays-until-in-review" }]);
  }
  if (sameOwner && task.status === "in_progress" && !pendingLabels) {
    // Between gates with nobody running it: the same execution is woken (R02).
    return transition(v, "wakeWorking", [{ kind: "wake", role, ruleId: "R05-working-stays-until-in-review" }]);
  }
  // A finished/failed round, a pending label hand-off or a stray DevOps label:
  // the state says who owns it, so it is reassigned and reopened (R02/R05/R06).
  const ruleId: RuleId = v.owner.ruleIds.includes("R06-pipeline-rejection-returns-to-developer") && v.owner.clear.length > 0 ? "R06-pipeline-rejection-returns-to-developer" : "R05-working-stays-until-in-review";
  return assignTransition(v, sameOwner ? "reopenWorking" : "labelHandoff", role, ruleId, quota, ["R05-working-stays-until-in-review"]);
}

const PRIORITY_LABEL = /^p([0-9])$/;

function admissionRank(v: ItemView, config: BoardConfig, workingBlocks: Set<string>): Array<number | string> {
  const labels = v.item.labels.map(normalizeName);
  const critical = labels.some((l) => config.criticalLabels.map(normalizeName).includes(l)) ? 0 : 1;
  const governance = config.governanceRepositories.some((g) => repositoryMatches(g, v.item.repository)) ? 0 : 1;
  // paperclip#451: the priority lane (SysAdmin > Manager > CTO) ranks first.
  const order = [...config.priorityLane.map(roleKey), ...config.rolePriority.filter((r) => !config.priorityLane.map(roleKey).includes(roleKey(r)))];
  const roleIndex = order.indexOf(roleKey(v.owner.role ?? ""));
  const role = roleIndex === -1 ? order.length : roleIndex;
  const block = workingBlocks.has(blockOf(v.item)) ? 0 : 1;
  const p = labels.map((l) => PRIORITY_LABEL.exec(l)?.[1]).find((d) => d !== undefined);
  return [critical, governance, role, block, p === undefined ? 9 : Number(p), normalizeName(v.item.repository), v.item.number];
}

function compareRank(a: Array<number | string>, b: Array<number | string>): number {
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

function blockOf(item: BoardItem): string {
  return normalizeName(item.block ?? item.repository);
}

/** Promotion group: the package/sub-issue tree (block), or the item alone. */
function groupOf(item: BoardItem): string {
  return item.block ? normalizeName(item.block) : itemKey(item);
}

export function decideBoard(state: BoardState, config: BoardConfig): BoardDecision {
  const nowMs = Date.parse(state.now);
  if (Number.isNaN(nowMs)) throw new Error("board state needs an ISO `now`");
  const quota = new Set((state.quotaExhaustedRoles ?? []).map(roleKey));
  const views = state.items.map((item) => view(item, config, nowMs));
  const transitions: Array<BoardTransition | null> = views.map((v) => decideItem(v, config, quota));
  const flags: BoardFlag[] = [];

  // R01: the board metric is the GitHub column count.
  const columns: Record<string, number> = {};
  for (const v of views) {
    const name = !v.open ? "closed" : v.column ?? "(none)";
    columns[name] = (columns[name] ?? 0) + 1;
  }

  // R16: an agent write by a personal login is a detectable deviation.
  const apps = new Set(config.appLogins.map(normalizeName));
  for (const v of views) {
    const login = v.item.agentActorLogin ? normalizeName(v.item.agentActorLogin) : null;
    if (login && !login.endsWith("[bot]") && !apps.has(login)) {
      flags.push({ key: v.key, ruleId: "R16-org-app-only-personal-login-flagged", message: `agent action by personal login ${login}` });
    }
  }

  // R08: occupancy once this round's own transitions land: a card handed off
  // to In Review frees its slot for a Ready card in the same round, a Ready
  // reassignment keeps its reserved slot and Working stays counted.
  const occupiedBefore = views.reduce((n, v) => n + (occupiesSlot(v, config) ? 1 : 0), 0);
  let occupied = 0;
  for (let i = 0; i < views.length; i += 1) {
    const t = transitions[i];
    const projected = t && t.name !== "none" ? view(applyTransition(views[i]!.item, t, state.now, {}).item, config, nowMs) : views[i]!;
    if (occupiesSlot(projected, config)) occupied += 1;
  }
  const workingBlocks = new Set(views.filter((v) => v.open && v.column === BOARD_COLUMNS.working).map((v) => blockOf(v.item)));

  // R08/R09: admission of eligible Ready cards, best rank first, up to the ceiling.
  const candidates = views
    .map((v, index) => ({ v, index }))
    .filter(({ v, index }) => transitions[index] === null && eligibleForAdmission(v, quota))
    .map(({ v, index }) => ({ v, index, rank: admissionRank(v, config, workingBlocks) }))
    .sort((a, b) => compareRank(a.rank, b.rank));
  let admitted = 0;
  // paperclip#451: the priority lane runs one execution at a time.
  const lane = config.priorityLane.map(roleKey);
  let laneBusy = views.some((v, i) => {
    const t = transitions[i];
    const projected = t && t.name !== "none" ? view(applyTransition(v.item, t, state.now, {}).item, config, nowMs) : v;
    return laneView(projected, lane);
  });
  for (const { v, index } of candidates) {
    const role = v.owner.role!;
    const outside = outsideCeiling(role, config);
    if (lane.includes(roleKey(role))) {
      if (laneHeldRole(role, config) && laneBusy) {
        transitions[index] = none(v, `priority lane busy: one execution at a time (${config.priorityLane.join(" > ")})`, "R08-ceiling-counts-whole-working-column");
        continue;
      }
      laneBusy = true;
    }
    if (!outside && occupied >= config.maxWorking) {
      transitions[index] = none(v, `ceiling ${config.maxWorking} reached (occupancy ${occupied})`, "R08-ceiling-counts-whole-working-column");
      continue;
    }
    // R03: assigned waiting stays Ready; the hand-on moves it when the run starts.
    transitions[index] = assignTransition(v, "admit", role, "R08-ceiling-counts-whole-working-column", quota, ["R03-plugin-assigns-working-is-not-a-queue", "R09-priority-governance-blocks-backlog-groups"]);
    if (!outside) occupied += 1;
    admitted += 1;
  }
  for (let i = 0; i < transitions.length; i += 1) {
    if (transitions[i] === null) transitions[i] = none(views[i]!, "not eligible for admission", "R08-ceiling-counts-whole-working-column");
  }

  // R11: publication of In Review by the rule in force.
  const publication = publicationStatus(state, config, columns, nowMs);
  let published = 0;
  if (publication.due) {
    const batch = `publication:${state.now}`;
    for (let i = 0; i < views.length; i += 1) {
      const v = views[i]!;
      if (!v.open || v.column !== BOARD_COLUMNS.inReview) continue;
      // Already in production: R12 moves it to Done (agents-brain-community#685).
      if (v.item.labels.map(normalizeName).includes(PRODUCTION_LABEL)) continue;
      // R18 over R11 (paperclip#348, CON-1858): a card without a complete gate
      // is not homologation; publication never carries it to DevOps.
      if (inReviewWithoutGates(v.item, config)) continue;
      if (publication.active === "human-approval-sunday-0900" && !v.item.labels.map(normalizeName).includes(config.publication.approvalLabel)) continue;
      if (quota.has("devops")) {
        transitions[i] = none(v, "quota exhausted for devops: publication waits", "R13-quota-stops-without-fallback");
        continue;
      }
      transitions[i] = transition(v, "publish", [
        { kind: "publish", role: "devops", batch, ruleId: "R11-publication-rule-from-config" },
        { kind: "wake", role: "devops", ruleId: "R12-deploy-only-devops-production-to-done" },
      ]);
      published += 1;
    }
  }

  // R09: Backlog promoted by group only when Ready is clean.
  let promoted = 0;
  const readyOpen = views.some((v) => v.open && v.column === BOARD_COLUMNS.ready);
  if (config.backlogPromotion.enabled && !readyOpen) {
    const backlog = views
      .map((v, index) => ({ v, index }))
      .filter(({ v }) => v.open && v.column === BOARD_COLUMNS.backlog);
    const ranked = [...backlog].sort((a, b) => compareRank(admissionRank(a.v, config, new Set()), admissionRank(b.v, config, new Set())));
    const head = ranked[0];
    if (head) {
      const group = groupOf(head.v.item);
      for (const { v, index } of backlog) {
        if (groupOf(v.item) !== group) continue;
        transitions[index] = transition(v, "promoteGroup", [{ kind: "moveColumn", from: BOARD_COLUMNS.backlog, to: BOARD_COLUMNS.ready, ruleId: "R09-priority-governance-blocks-backlog-groups" }]);
        promoted += 1;
      }
    }
  }

  return {
    transitions: transitions as BoardTransition[],
    flags,
    summary: {
      columns,
      occupancy: occupiedBefore,
      maxWorking: config.maxWorking,
      eligibleReady: candidates.length,
      admitted,
      published,
      promoted,
      publication,
    },
  };
}

// ---------------------------------------------------------------------------
// Reference applier (pure): what the board looks like once a decision landed
// ---------------------------------------------------------------------------

export interface ApplyOptions {
  /** Apply publish actions (close + production + Done). The shadow leaves them to DevOps. */
  publish?: boolean;
  /** Id for a new execution; default `${key}#exec`. */
  newTaskId?: (key: string) => string;
}

/** One item after its own transition (pure). `published` tells whether a publish landed. */
export function applyTransition(item: BoardItem, t: BoardTransition, now: string, options: ApplyOptions = {}): { item: BoardItem; published: boolean } {
  if (t.name === "none") return { item, published: false };
  const next: BoardItem = { ...item, labels: [...item.labels], task: item.task ? { ...item.task } : null };
  let published = false;
  for (const action of t.actions) {
    switch (action.kind) {
      case "assign": {
        if (!next.task) {
          next.task = { id: options.newTaskId?.(t.key) ?? `${t.key}#exec`, status: "todo", assigneeRole: action.role, activeRun: false, monitorAt: null };
        } else {
          const keepsRun = next.task.assigneeRole === action.role && next.task.activeRun;
          next.task.assigneeRole = action.role;
          if (!keepsRun) {
            next.task.activeRun = false;
            if (REOPENABLE.has(next.task.status) || next.task.status === "in_progress") next.task.status = "todo";
          }
        }
        break;
      }
      case "handOn":
        next.column = action.to;
        next.inProject = true;
        break;
      case "handOff":
        if (action.to) next.column = action.to;
        if (action.stopExecution && next.task) {
          next.task.status = "backlog";
          next.task.activeRun = false;
        }
        break;
      case "moveColumn":
        next.column = action.to;
        next.inProject = true;
        break;
      case "addLabel":
        if (!next.labels.map(normalizeName).includes(action.label)) next.labels.push(action.label);
        break;
      case "removeLabel":
        next.labels = next.labels.filter((l) => normalizeName(l) !== action.label);
        break;
      case "publish":
        if (options.publish) {
          next.state = "closed";
          next.column = BOARD_COLUMNS.done;
          if (!next.labels.includes(PRODUCTION_LABEL)) next.labels.push(PRODUCTION_LABEL);
          if (next.task) {
            next.task.status = "done";
            next.task.activeRun = false;
          }
          published = true;
        }
        break;
      case "wake":
      case "none":
        break;
    }
  }
  return { item: next, published };
}

/** paperclip#348 cut-over: the column the machine decides for one card. */
export interface ColumnVerdict {
  /** Normalized column the card ends in (its current one when nothing moves). */
  column: string | null;
  transition: string;
  ruleIds: RuleId[];
}

/**
 * paperclip#348 cut-over: the column the machine decides for one card after
 * its task changed (status, assignee, run). Pure: the state is patched in a
 * copy (current column from the link, new task fields), decideBoard() runs on
 * the whole board (the ceiling needs it) and only this card's transition is
 * applied. Null when the card is not in the state: no opinion.
 */
export function machineColumnFor(
  state: BoardState,
  key: string,
  patch: { column?: string | null; task?: BoardTask | null },
  config: BoardConfig,
): ColumnVerdict | null {
  const wanted = normalizeName(key);
  const index = state.items.findIndex((i) => itemKey(i) === wanted);
  if (index < 0) return null;
  const item = state.items[index]!;
  const patched: BoardItem = {
    ...item,
    column: patch.column !== undefined ? patch.column : item.column,
    task: patch.task !== undefined ? patch.task : item.task,
  };
  const items = state.items.slice();
  items[index] = patched;
  const decision = decideBoard({ ...state, items }, config);
  const t = decision.transitions.find((x) => x.key === wanted);
  const current = patched.column ? normalizeName(patched.column) : null;
  if (!t || t.name === "none") return { column: current, transition: "none", ruleIds: t?.ruleIds ?? [] };
  const applied = applyTransition(patched, t, state.now, { publish: false }).item;
  return { column: applied.column ? normalizeName(applied.column) : null, transition: t.name, ruleIds: t.ruleIds };
}

/** Copy of the state with one card moved (what an applied column move leaves). */
export function withColumn(state: BoardState, key: string, column: string): BoardState {
  const wanted = normalizeName(key);
  return { ...state, items: state.items.map((i) => (itemKey(i) === wanted ? { ...i, column } : i)) };
}

export function applyDecision(state: BoardState, decision: BoardDecision, options: ApplyOptions = {}): BoardState {
  const byKey = new Map(decision.transitions.map((t) => [t.key, t] as const));
  let lastPublicationAt = state.lastPublicationAt ?? null;
  const items = state.items.map((item) => {
    const t = byKey.get(itemKey(item));
    if (!t) return item;
    const result = applyTransition(item, t, state.now, options);
    if (result.published) lastPublicationAt = state.now;
    return result.item;
  });
  return { ...state, items, lastPublicationAt };
}

// ---------------------------------------------------------------------------
// Invariants: a deviation is a broken invariant, named by its rule
// ---------------------------------------------------------------------------

export interface InvariantViolation {
  ruleId: RuleId;
  key: string | null;
  message: string;
}

/**
 * Compares two consecutive reads (before/after a pass of whatever acted:
 * the plugin, the machine or the simulation applier) and names each broken
 * rule. Agents' own label changes are not violations; columns, assignment and
 * executions are.
 */
export function checkInvariants(before: BoardState, after: BoardState, config: BoardConfig): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const nowMs = Date.parse(after.now);
  const prior = new Map(before.items.map((i) => [itemKey(i), i] as const));
  const beforeReadyOpen = before.items.some((i) => i.state === "open" && normalizeName(i.column ?? "") === BOARD_COLUMNS.ready);
  const taskOwners = new Map<string, string>();

  for (const item of after.items) {
    const key = itemKey(item);
    const was = prior.get(key);
    const column = item.column ? normalizeName(item.column) : null;
    const wasColumn = was?.column ? normalizeName(was.column) : null;

    // R02: one execution per issue; a new execution while one existed is a duplicate.
    if (item.task) {
      const owner = taskOwners.get(item.task.id);
      if (owner && owner !== key) violations.push({ ruleId: "R02-one-execution-per-issue", key, message: `execution ${item.task.id} also linked to ${owner}` });
      taskOwners.set(item.task.id, key);
      if (was?.task && was.task.id !== item.task.id) violations.push({ ruleId: "R02-one-execution-per-issue", key, message: `execution replaced (${was.task.id} -> ${item.task.id}) instead of reopened` });
    }

    // Untouched (same object): nothing changed for this item.
    if (!was || was === item) continue;

    // R05: Working never goes back to Ready (or Backlog) between gates.
    // paperclip#414: no exception, a stage task waiting in_review included (R17).
    if (wasColumn === BOARD_COLUMNS.working && (column === BOARD_COLUMNS.ready || column === BOARD_COLUMNS.backlog)) {
      violations.push({ ruleId: "R05-working-stays-until-in-review", key, message: `Working -> ${column}` });
    }

    // R10: In Review is never rerouted to an operational agent nor sent back.
    // R18: an ungated card parked in In Review is the one exception.
    if (wasColumn === BOARD_COLUMNS.inReview && item.state === "open" && !inReviewWithoutGates(was, config)) {
      if (column === BOARD_COLUMNS.ready || column === BOARD_COLUMNS.working) {
        violations.push({ ruleId: "R10-human-columns-untouchable-in-review-frozen", key, message: `In Review -> ${column}` });
      }
      const role = item.task?.assigneeRole ?? null;
      if (role && role !== was.task?.assigneeRole && role !== "devops") {
        violations.push({ ruleId: "R10-human-columns-untouchable-in-review-frozen", key, message: `In Review rerouted to ${role}` });
      }
    }

    // R10: Backlog / Blocked / human columns untouched (group promotion to Ready excepted).
    if (isHumanColumn(wasColumn, config)) {
      const toReady = config.backlogPromotion.enabled && wasColumn === BOARD_COLUMNS.backlog && column === BOARD_COLUMNS.ready;
      // paperclip#385: a child of an admitted parent joins its package on any board load.
      const parentColumn = was.parentKey ? normalizeName(prior.get(normalizeName(was.parentKey))?.column ?? "") : "";
      const completion = toReady && ADMITTED_PARENT_COLUMNS.has(parentColumn);
      const promotion = toReady && (!beforeReadyOpen || completion);
      const moved = column !== wasColumn && !promotion;
      const nowLabels = [...item.labels].map(normalizeName).sort();
      const wasLabels = [...was.labels].map(normalizeName).sort();
      // The completion may add the first stage label; anything else is a touch.
      const added = nowLabels.filter((l) => !wasLabels.includes(l));
      const onlyStageAdded = completion && wasLabels.every((l) => nowLabels.includes(l)) && added.length > 0 && stageRoles(added).length === added.length;
      const relabelled = JSON.stringify(nowLabels) !== JSON.stringify(wasLabels) && !onlyStageAdded;
      // Task status is left out: an agent may finish its own run concurrently.
      const reassigned = (item.task?.assigneeRole ?? null) !== (was.task?.assigneeRole ?? null);
      if (moved || relabelled || reassigned) {
        violations.push({ ruleId: "R10-human-columns-untouchable-in-review-frozen", key, message: `${wasColumn} card touched (${[moved && `column -> ${column}`, relabelled && "labels", reassigned && "task"].filter(Boolean).join(", ")})` });
      }
    }

    // R14: auto-add never resets the column of an item already on the board.
    if (wasColumn && column && wasColumn !== column && column === BOARD_COLUMNS.backlog && wasColumn !== BOARD_COLUMNS.backlog) {
      violations.push({ ruleId: "R14-new-issue-in-backlog-autoadd-never-resets", key, message: `${wasColumn} reset to backlog` });
    }

    // R07: DevOps never hands a card on to Working.
    if (wasColumn !== BOARD_COLUMNS.working && column === BOARD_COLUMNS.working && item.task?.assigneeRole === "devops") {
      violations.push({ ruleId: "R07-gates-complete-wake-devops-handoff-in-review", key, message: "DevOps handed a card on to Working" });
    }
  }

  // Whole-board checks on the after state.
  const views = after.items.map((item) => view(item, config, nowMs));
  const occAfter = views.reduce((n, v) => n + (occupiesSlot(v, config) ? 1 : 0), 0);
  // "Admission never passes the ceiling": a card newly given a slot from Ready
  // (or from outside the board) while the ceiling is exceeded. A card already
  // in Working changing hands, or a monitor that expired, is not an admission.
  const beforeNowMs = Date.parse(before.now);
  const admittedNow = views.filter((v) => {
    if (!occupiesSlot(v, config)) return false;
    const was = prior.get(v.key);
    if (!was) return true;
    const wasView = view(was, config, beforeNowMs);
    if (occupiesSlot(wasView, config) || wasView.column === BOARD_COLUMNS.working) return false;
    return !(was.task && LIVE.has(was.task.status));
  });
  if (occAfter > config.maxWorking && admittedNow.length > 0) {
    violations.push({ ruleId: "R08-ceiling-counts-whole-working-column", key: admittedNow[0]!.key, message: `occupancy ${occAfter} above ceiling ${config.maxWorking} after admitting ${admittedNow.length} card(s)` });
  }
  const quota = new Set((after.quotaExhaustedRoles ?? []).map(roleKey));
  // A card promoted from Backlog in this same pass is admitted on the next one.
  const eligible = views.filter((v) => eligibleForAdmission(v, quota) && !outsideCeiling(v.owner.role, config)
    && normalizeName(prior.get(v.key)?.column ?? "") !== BOARD_COLUMNS.backlog);
  if (occAfter < config.maxWorking && eligible.length > 0) {
    violations.push({ ruleId: "R08-ceiling-counts-whole-working-column", key: null, message: `occupancy ${occAfter} below ceiling ${config.maxWorking} with ${eligible.length} eligible Ready card(s)` });
  }
  for (const v of views) {
    if (!v.open || (v.column !== BOARD_COLUMNS.ready && v.column !== BOARD_COLUMNS.working)) continue;
    const task = v.item.task;
    // R07: gates complete heads to DevOps (or In Review) in the same round.
    if (v.owner.role === "devops" && !quota.has("devops") && !v.humanWorking && !task?.humanOwned && !task?.activeRun && task?.assigneeRole !== "devops") {
      violations.push({ ruleId: "R07-gates-complete-wake-devops-handoff-in-review", key: v.key, message: `gates complete but the task is with ${task?.assigneeRole ?? "nobody"}` });
    }
    // R07: DevOps does not work Ready/Working without the gates.
    if (task?.assigneeRole === "devops" && task.activeRun && v.owner.role !== "devops" && v.owner.role !== null) {
      violations.push({ ruleId: "R07-gates-complete-wake-devops-handoff-in-review", key: v.key, message: "DevOps working a card whose gates are incomplete" });
    }
  }
  const apps = new Set(config.appLogins.map(normalizeName));
  for (const item of after.items) {
    const login = item.agentActorLogin ? normalizeName(item.agentActorLogin) : null;
    if (login && !login.endsWith("[bot]") && !apps.has(login)) {
      violations.push({ ruleId: "R16-org-app-only-personal-login-flagged", key: itemKey(item), message: `agent action by personal login ${login}` });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Shadow comparison: decision vs what actually happened
// ---------------------------------------------------------------------------

export interface Divergence {
  key: string;
  field: "column" | "assignee";
  expected: string | null;
  actual: string | null;
  ruleIds: RuleId[];
  transition: string;
}

/**
 * Items whose column or assignee after the real pass differs from what the
 * machine's decision would have produced. Publication is DevOps's own work
 * and wakes change nothing, so neither is compared.
 */
export function diffOutcome(before: BoardState, decision: BoardDecision, actual: BoardState): Divergence[] {
  const expected = applyDecision(before, decision, { publish: false });
  const expectedByKey = new Map(expected.items.map((i) => [itemKey(i), i] as const));
  const beforeByKey = new Map(before.items.map((i) => [itemKey(i), i] as const));
  const transitionByKey = new Map(decision.transitions.map((t) => [t.key, t] as const));
  const out: Divergence[] = [];
  for (const item of actual.items) {
    const key = itemKey(item);
    const want = expectedByKey.get(key);
    const was = beforeByKey.get(key);
    if (!want || !was) continue;
    const t = transitionByKey.get(key);
    const rules = t?.ruleIds ?? [];
    const name = t?.name ?? "none";
    const col = (c: string | null) => (c ? normalizeName(c) : null);
    if (col(want.column) !== col(item.column) && item.state === "open") {
      out.push({ key, field: "column", expected: col(want.column), actual: col(item.column), ruleIds: rules, transition: name });
    }
    const wantRole = want.task?.assigneeRole ?? null;
    const gotRole = item.task?.assigneeRole ?? null;
    // An unimported card the machine would only admit counts once (assignee), not twice.
    if (wantRole !== gotRole && (wantRole !== null || was.task !== null)) {
      out.push({ key, field: "assignee", expected: wantRole, actual: gotRole, ruleIds: rules, transition: name });
    }
  }
  return out;
}
