import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companySecretProviderConfigs, issues } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { readTeamPassSettings, teamPassProvider } from "../secrets/teampass-provider.js";
import type { SecretProviderVaultRuntimeConfig } from "../secrets/types.js";
import { issueService } from "./issues.js";
import { secretService } from "./secrets.js";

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
): Promise<{ checked: number; tasksCreated: number }> {
  const secrets = secretService(db);
  const vaults = await db
    .select()
    .from(companySecretProviderConfigs)
    .where(and(
      eq(companySecretProviderConfigs.provider, "teampass"),
      inArray(companySecretProviderConfigs.status, ["ready", "warning"]),
    ));
  let checked = 0;
  let tasksCreated = 0;
  for (const vault of vaults) {
    const settings = readTeamPassSettings(vault.config ?? {});
    if (!settings.versionCheckEnabled) continue;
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

/** Starts the periodic TeamPass version check inside the Paperclip server. */
export function startTeamPassVersionCheck(db: Db, canRun: () => boolean): () => void {
  const run = () => {
    if (!canRun()) return;
    void runTeamPassVersionCheck(db).catch((err) => logger.warn({ err }, "teampass version check sweep failed"));
  };
  const first = setTimeout(run, 2 * 60_000);
  first.unref?.();
  const timer = setInterval(run, TEAMPASS_VERSION_CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
