import { readLocalEncryptedMasterKeyForBackup } from "../secrets/local-encrypted-provider.js";
import { teamPassProvider } from "../secrets/teampass-provider.js";
import type { SecretProviderVaultRuntimeConfig } from "../secrets/types.js";
import { unprocessable } from "../errors.js";
import { resolveDecisionSigningSecret } from "./decision-signing.js";

/**
 * Copies the instance keys into a TeamPass vault (ControleOnline fork #89,
 * related to #87). Each run writes new, dated items so an earlier backup is
 * never overwritten; restore means putting the value back in the key file.
 */
export interface InstanceKeyBackupResult {
  saved: Array<{ key: "master.key" | "decision-signing.key"; itemId: number; label: string }>;
  failed: Array<{ key: "master.key" | "decision-signing.key"; reason: string }>;
}

type KeyReader = { key: "master.key" | "decision-signing.key"; read: () => string; description: string };

const KEY_READERS: KeyReader[] = [
  {
    key: "master.key",
    read: () => readLocalEncryptedMasterKeyForBackup(),
    description:
      "Paperclip secrets master key (base64). Without it, the secrets Paperclip encrypts itself can't be read after a restore. Restore it into the secrets master.key file (or PAPERCLIP_SECRETS_MASTER_KEY).",
  },
  {
    key: "decision-signing.key",
    read: () => resolveDecisionSigningSecret({ allowCreate: false }),
    description:
      "Paperclip decision signing key. Restore it into decision-signing.key next to the secrets master key (or PAPERCLIP_DECISION_SIGNING_SECRET).",
  },
];

export async function backupInstanceKeysToTeamPass(
  providerConfig: SecretProviderVaultRuntimeConfig | null,
  deps: { readers?: KeyReader[]; provider?: Pick<typeof teamPassProvider, "writeStandaloneItem">; now?: () => Date } = {},
): Promise<InstanceKeyBackupResult> {
  if (!providerConfig || providerConfig.provider !== "teampass") {
    throw unprocessable("Only TeamPass vaults can hold the instance keys");
  }
  const provider = deps.provider ?? teamPassProvider;
  const stamp = (deps.now?.() ?? new Date()).toISOString().slice(0, 16).replace("T", " ");
  const result: InstanceKeyBackupResult = { saved: [], failed: [] };
  for (const reader of deps.readers ?? KEY_READERS) {
    const label = `Paperclip instance ${reader.key} (${stamp} UTC)`;
    try {
      const value = reader.read();
      const { itemId } = await provider.writeStandaloneItem({
        providerConfig,
        label,
        value,
        description: reader.description,
      });
      result.saved.push({ key: reader.key, itemId, label });
    } catch (error) {
      result.failed.push({
        key: reader.key,
        reason: error instanceof Error ? error.message.replace(/[A-Za-z0-9+/=]{32,}/g, "[redacted]") : "Could not back up this key.",
      });
    }
  }
  return result;
}
