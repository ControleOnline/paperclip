/**
 * ControleOnline fork (#311): groups loose issues with evident siblings under
 * a parent issue, and alerts the Manager about what it does not group. See
 * packaging.ts for the rules.
 */
import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { GitHubClient } from "./github-client.js";
import {
  PACKAGES_DEFAULTS,
  alertBody,
  entryKey,
  parentBody,
  parentTitle,
  reasonOf,
  siblingsOf,
  type PackageEntry,
  type PackagesConfig,
  type SiblingGroup,
} from "./packaging.js";

const STATE_NAMESPACE = "github-issues";
const ALERT_STATE_KEY = "packages:loose_siblings";
const FINISHED = new Set<Issue["status"]>(["done", "cancelled"]);
/** After a parent got no child, the group only alerts for this long before trying again. */
const FAILED_RETRY_MS = 24 * 3_600_000;

export interface GrouperDeps {
  ctx: Pick<PluginContext, "issues" | "state" | "activity" | "logger">;
  pluginId: string;
  companyId: string;
  owner: string;
  config: PackagesConfig | undefined;
  client: Pick<GitHubClient, "createIssue" | "addSubIssue" | "closeIssue">;
  warn: (message: string) => void;
  now: () => Date;
}

export interface GroupingResult {
  /** Triggers that wait (alert mode, or parents capped for this pass): entryKey. */
  held: Set<string>;
  /** Parents created in this pass, as owner/repo#number. */
  parents: string[];
  /** Groups reported to the Manager. */
  alerted: number;
}

export class PackageGrouper {
  private readonly cfg: PackagesConfig;

  constructor(private readonly deps: GrouperDeps) {
    this.cfg = deps.config ?? PACKAGES_DEFAULTS;
  }

  private parentRepository(group: SiblingGroup): string {
    const configured = this.cfg.parentRepository;
    if (configured) return configured.includes("/") ? configured : `${this.deps.owner}/${configured}`;
    return group.members[0]!.repository;
  }

  /**
   * `triggers` are the loose issues entering an open column (to import or
   * promote); `pool` is every issue of the pass, where their siblings are.
   * Grouped members get parent_issue_url set in place, so later steps of the
   * same pass see them as children.
   */
  async run(triggers: PackageEntry[], pool: PackageEntry[]): Promise<GroupingResult> {
    const result: GroupingResult = { held: new Set(), parents: [], alerted: 0 };
    if (this.cfg.grouping === "off") return result;
    const done = new Set<string>();
    const alerts: SiblingGroup[] = [];
    const batches: SiblingGroup[] = [];
    for (const trigger of triggers) {
      if (done.has(entryKey(trigger))) continue;
      const group = siblingsOf(trigger, pool, this.cfg);
      if (!group) continue;
      for (const member of group.members) done.add(entryKey(member));
      const certain = group.kind !== "batch";
      if (!certain) {
        // A batch is a guess: alert once, and let the issues go on.
        batches.push(group);
        continue;
      }
      if (this.cfg.grouping === "alert" || result.parents.length >= this.cfg.maxParentsPerPass || (await this.recentlyFailed(group))) {
        // "Em vez de seguir sozinha": the loose issue waits for its parent.
        alerts.push(group);
        for (const member of group.members) result.held.add(entryKey(member));
        continue;
      }
      try {
        const parent = await this.createParent(group);
        result.parents.push(parent);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.warn(`package parent for ${entryKey(trigger)} failed: ${message}`);
        alerts.push(group);
        for (const member of group.members) result.held.add(entryKey(member));
      }
    }
    result.alerted = alerts.length + batches.length;
    await this.alert(alerts);
    for (const batch of batches) await this.alertBatch(batch);
    return result;
  }

  private async createParent(group: SiblingGroup): Promise<string> {
    const repository = this.parentRepository(group);
    const parent = await this.deps.client.createIssue(repository, { title: parentTitle(group), body: parentBody(group) });
    const parentRef = `${repository}#${parent.number}`;
    const parentUrl = parent.html_url ?? `https://github.com/${repository}/issues/${parent.number}`;
    const attached: string[] = [];
    for (const member of group.members) {
      try {
        await this.deps.client.addSubIssue(repository, parent.number, member.raw.id);
        member.raw.parent_issue_url = parentUrl;
        attached.push(entryKey(member));
      } catch (error) {
        this.deps.warn(`sub-issue ${entryKey(member)} → ${parentRef} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (attached.length === 0) {
      // No child attached (permission, 422): close the empty parent and remember
      // the group, so the next passes alert instead of opening one more parent.
      await this.deps.ctx.state.set(this.failedScope(group), this.deps.now().toISOString());
      try {
        await this.deps.client.closeIssue(repository, parent.number);
      } catch (error) {
        this.deps.warn(`closing empty parent ${parentRef} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw new Error(`no sub-issue attached to ${parentRef}; parent closed`);
    }
    const message = `Grouped ${attached.length} GitHub issues (${reasonOf(group.kind)}) under ${parentRef}`;
    this.deps.ctx.logger.info("github package grouped", { companyId: this.deps.companyId, parent: parentRef, kind: group.kind, children: attached });
    try {
      await this.deps.ctx.activity.log({
        companyId: this.deps.companyId,
        message,
        metadata: { providerKey: "github", feature: "packages", parent: parentRef, kind: group.kind, children: attached },
      });
    } catch (error) {
      this.deps.ctx.logger.warn("github activity log failed", { error: String(error) });
    }
    return parentRef;
  }

  private failedScope(group: SiblingGroup) {
    return { scopeKind: "company" as const, scopeId: this.deps.companyId, namespace: STATE_NAMESPACE, stateKey: `packages:failed:${group.key}` };
  }

  private async recentlyFailed(group: SiblingGroup): Promise<boolean> {
    const at = await this.deps.ctx.state.get(this.failedScope(group));
    const t = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return !Number.isNaN(t) && this.deps.now().getTime() - t < FAILED_RETRY_MS;
  }

  /** The Manager. Without one the alert stays in the connector health (never the owner's inbox). */
  private get assignee(): { assigneeAgentId: string } | null {
    return this.cfg.alertAgentId ? { assigneeAgentId: this.cfg.alertAgentId } : null;
  }

  /**
   * A batch goes on into the queue, so the issues stop being triggers on the
   * next sync: its alert is one task per batch that the Manager closes.
   */
  private async alertBatch(group: SiblingGroup): Promise<void> {
    const { ctx, companyId } = this.deps;
    this.deps.warn(`packages: possible batch ${group.key} (${group.members.length} issues) without a parent`);
    const assignee = this.assignee;
    if (!assignee) return;
    const scope = { scopeKind: "company" as const, scopeId: companyId, namespace: STATE_NAMESPACE, stateKey: `packages:batch:${group.key}` };
    if (await ctx.state.get(scope)) return;
    const created = await ctx.issues.create({
      companyId,
      title: "Possível pacote sem mãe: issues criadas em lote",
      description: `${alertBody([group])}\n\nAberta pelo conector GitHub Issues (#311). As issues seguem para a fila; feche esta task depois de agrupar ou de confirmar que são independentes.`,
      status: "todo",
      priority: "medium",
      ...assignee,
      originKind: `plugin:${this.deps.pluginId}:packages`,
      originId: `batch:${group.key}`,
    });
    await ctx.state.set(scope, created.id);
  }

  /** One alert task, kept up to date while loose siblings remain and closed when none do. */
  private async alert(groups: SiblingGroup[]): Promise<void> {
    const { ctx, companyId } = this.deps;
    const scope = { scopeKind: "company" as const, scopeId: companyId, namespace: STATE_NAMESPACE, stateKey: ALERT_STATE_KEY };
    const storedId = await ctx.state.get(scope);
    const existing = typeof storedId === "string" ? await ctx.issues.get(storedId, companyId) : null;
    if (groups.length === 0) {
      if (existing && !FINISHED.has(existing.status)) {
        await ctx.issues.update(existing.id, { status: "done" }, companyId);
        await ctx.issues.createComment(existing.id, "Resolvido automaticamente: nenhuma issue solta com irmãs evidentes na última sincronização.", companyId);
      }
      return;
    }
    const description = `${alertBody(groups)}\n\nAberta pelo conector GitHub Issues (#311). Esta task fecha sozinha quando não restam issues soltas com irmãs.`;
    this.deps.warn(`packages: ${groups.length} loose issue group(s) with evident siblings`);
    const assignee = this.assignee;
    if (!assignee) return;
    if (existing) {
      const reopen = FINISHED.has(existing.status);
      if (!reopen && existing.description === description) return;
      await ctx.issues.update(existing.id, { description, ...(reopen ? { status: "todo" as const, ...assignee } : {}) }, companyId);
      return;
    }
    const created = await ctx.issues.create({
      companyId,
      title: "Issues soltas com irmãs evidentes: agrupar em pacote",
      description,
      status: "todo",
      priority: "medium",
      ...assignee,
      originKind: `plugin:${this.deps.pluginId}:packages`,
      originId: "loose_siblings",
    });
    await ctx.state.set(scope, created.id);
  }
}
