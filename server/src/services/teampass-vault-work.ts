import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companySecretProviderConfigs, issues } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { readTeamPassSettings, teamPassProvider } from "../secrets/teampass-provider.js";
import type { SecretProviderVaultRuntimeConfig } from "../secrets/types.js";
import { issueService } from "./issues.js";
import { secretService } from "./secrets.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

/**
 * TeamPass vault upkeep (ControleOnline fork #89).
 *
 * Without AI and without a routine: for every TeamPass vault with the version
 * check on, compare the installed TeamPass with the newest stable release of
 * nilsteampassnet/TeamPass. A newer release opens one task per version and
 * vault (never twice) for the chosen agent, by default the DevOps agent.
 */

export const TEAMPASS_VERSION_CHECK_INTERVAL_MS = 6 * 60 * 60_000;

type VersionCheckDeps = {
  checkVersion: typeof teamPassProvider.checkVersion;
};

type VersionCheckOptions = {
  /** Only check vaults this returns true for (all vaults when omitted). */
  isDue?: (vault: { id: string; healthCheckedAt: Date | null }) => boolean;
  /** Called for each vault a check was attempted on. */
  onAttempt?: (vaultId: string) => void;
};

export function teamPassUpgradeOriginId(providerConfigId: string, version: string) {
  return `teampass-version:${providerConfigId}:${version}`;
}

async function pickAssignee(db: Db, companyId: string, preferredAgentId: string | null): Promise<string | null> {
  const rows = await db
    .select({ id: agents.id, name: agents.name, role: agents.role, title: agents.title, status: agents.status })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
  if (preferredAgentId) {
    const preferred = rows.find((row) => row.id === preferredAgentId);
    if (preferred) return preferred.id;
  }
  const devops = rows.find((row) =>
    [row.name, row.role, row.title].some((value) => typeof value === "string" && /dev\s*-?\s*ops/i.test(value)),
  );
  return devops?.id ?? null;
}

export function teamPassUpgradeDescription(input: {
  vaultName: string;
  url: string;
  installed: string;
  latest: { version: string; url: string; notes: string };
}) {
  const notes = input.latest.notes.trim();
  return [
    `The TeamPass behind the vault **${input.vaultName}** (${input.url}) runs ${input.installed}. The newest stable release is **${input.latest.version}**.`,
    "",
    `Release: ${input.latest.url}`,
    "",
    "## Upgrade steps",
    "1. Back up the TeamPass database and its `includes/config` / saltkey files.",
    "2. Read the changelog below for breaking changes and required PHP or database versions.",
    "3. Put TeamPass in maintenance mode, replace the files with the new release, keep the config files.",
    "4. Run the TeamPass upgrade (`/install/upgrade.php` or the CLI upgrade script) until it finishes.",
    "5. Turn maintenance mode off, log in, and confirm the API still answers (Paperclip: Secrets > Vaults > Check connection).",
    "6. Close this task once Paperclip shows the vault as up to date.",
    "",
    "## Changelog",
    notes ? notes : "_The release has no notes; see the release page._",
  ].join("\n");
}

export async function runTeamPassVersionCheck(
  db: Db,
  deps: VersionCheckDeps = { checkVersion: (config) => teamPassProvider.checkVersion(config) },
  options: VersionCheckOptions = {},
): Promise<{ checked: number; tasksCreated: number }> {
  const secrets = secretService(db);
  const vaults = await listVersionCheckVaults(db);
  let checked = 0;
  let tasksCreated = 0;
  for (const { vault, settings } of vaults) {
    if (options.isDue && !options.isDue(vault)) continue;
    options.onAttempt?.(vault.id);
    try {
      // Refresh the vault status shown in the panel (connection + version).
      await secrets.checkProviderConfigHealth(vault.id);
      const runtime = (await secrets.getProviderVaultRuntimeConfig(vault.id)) as SecretProviderVaultRuntimeConfig;
      const status = await deps.checkVersion(runtime);
      checked++;
      if (!status.updateAvailable || !status.installed || !status.latest) continue;
      const originId = teamPassUpgradeOriginId(vault.id, status.latest.version);
      const existing = await db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, vault.companyId), eq(issues.originId, originId)))
        .limit(1);
      if (existing.length > 0) continue;
      const assigneeAgentId = await pickAssignee(db, vault.companyId, settings.versionCheckAgentId);
      await issueService(db).create(vault.companyId, {
        title: `Upgrade TeamPass to ${status.latest.version} (${vault.displayName})`,
        description: teamPassUpgradeDescription({
          vaultName: vault.displayName,
          url: settings.url,
          installed: status.installed,
          latest: status.latest,
        }),
        status: "todo",
        priority: "medium",
        assigneeAgentId,
        originKind: "manual",
        originId,
        idempotencyKey: originId,
      });
      tasksCreated++;
      logger.info({ companyId: vault.companyId, providerConfigId: vault.id, version: status.latest.version }, "teampass upgrade task opened");
    } catch (err) {
      logger.warn({ err, companyId: vault.companyId, providerConfigId: vault.id }, "teampass version check failed");
    }
  }
  return { checked, tasksCreated };
}

async function listVersionCheckVaults(db: Db) {
  const vaults = await db
    .select()
    .from(companySecretProviderConfigs)
    .where(and(
      eq(companySecretProviderConfigs.provider, "teampass"),
      inArray(companySecretProviderConfigs.status, ["ready", "warning"]),
    ));
  return vaults
    .map((vault) => ({ vault, settings: readTeamPassSettings(vault.config ?? {}) }))
    .filter(({ settings }) => settings.versionCheckEnabled);
}

/**
 * Registers the TeamPass version check with the server's maintenance
 * scheduler. Each vault is due 6 hours after its last check (the version
 * check refreshes `health_checked_at`); with no vault to check there is no
 * deadline, so an instance without TeamPass issues no queries. Creating or
 * updating a TeamPass vault wakes the queue (see `secretService`).
 */
export function registerTeamPassVersionCheckWork(
  db: Db,
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  canRun: () => boolean,
) {
  // A failed check leaves `health_checked_at` unchanged; the attempt time
  // keeps such a vault from being retried before its next 6-hour slot.
  const attemptedAt = new Map<string, number>();
  const lastCheckedAt = (vault: { id: string; healthCheckedAt: Date | null }) =>
    Math.max(vault.healthCheckedAt?.getTime() ?? 0, attemptedAt.get(vault.id) ?? 0);
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.teamPassVersionCheck, {
    canRun,
    retryMs: 60_000,
    run: async (signal) => {
      if (signal.aborted) return;
      const now = Date.now();
      await runTeamPassVersionCheck(db, undefined, {
        isDue: (vault) => lastCheckedAt(vault) + TEAMPASS_VERSION_CHECK_INTERVAL_MS <= now,
        onAttempt: (vaultId) => { attemptedAt.set(vaultId, now); },
      }).catch((err) => logger.warn({ err }, "teampass version check sweep failed"));
    },
    next: async () => {
      const vaults = await listVersionCheckVaults(db);
      const known = new Set(vaults.map(({ vault }) => vault.id));
      for (const id of attemptedAt.keys()) if (!known.has(id)) attemptedAt.delete(id);
      if (vaults.length === 0) return null;
      return Math.min(...vaults.map(({ vault }) => lastCheckedAt(vault) + TEAMPASS_VERSION_CHECK_INTERVAL_MS));
    },
  });
}
