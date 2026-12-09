import { createHash } from "node:crypto";
import type { SecretProviderConfigDiscoveryPreviewResult } from "@paperclipai/shared";
import { localEncryptedProvider } from "./local-encrypted-provider.js";
import {
  compareTeamPassVersions,
  createTeamPassClient,
  fetchLatestTeamPassRelease,
  teamPassError,
  type TeamPassClient,
  type TeamPassFetch,
  type TeamPassRelease,
} from "./teampass-client.js";
import type {
  PreparedSecretVersion,
  SecretProviderModule,
  SecretProviderVaultRuntimeConfig,
  SecretProviderWriteContext,
  StoredSecretVersionMaterial,
} from "./types.js";

/**
 * TeamPass secret provider (ControleOnline fork #89).
 *
 * Paperclip keeps only a reference (the TeamPass item id) and the value lives
 * in the company's own TeamPass. Values resolve at runtime through the API with
 * a short in-memory cache; a TeamPass failure is fail-closed once the cache
 * entry expires, so a stale value is never served past its TTL.
 */

interface TeamPassItemMaterial extends StoredSecretVersionMaterial {
  scheme: "teampass_item_v1";
  itemId: number;
  folderId: number | null;
  /** "base64" when the value carries characters TeamPass would HTML-escape. */
  encoding: "plain" | "base64";
  /** True when Paperclip created the item in this write (rollback may delete it). */
  createdItem: boolean;
}

export interface TeamPassRuntimeSettings {
  url: string;
  login: string;
  apiKeySecretId: string;
  passwordSecretId: string;
  folderId: number | null;
  folderLabel: string | null;
  cacheTtlSeconds: number;
  versionCheckEnabled: boolean;
  versionCheckAgentId: string | null;
}

export interface TeamPassVersionStatus {
  installed: string | null;
  latest: TeamPassRelease | null;
  updateAvailable: boolean;
}

const DEFAULT_CACHE_TTL_SECONDS = 60;
const valueCache = new Map<string, { value: string; expiresAt: number }>();

export function clearTeamPassValueCache() {
  valueCache.clear();
}

export function readTeamPassSettings(config: Record<string, unknown> | null | undefined): TeamPassRuntimeSettings {
  const record = config ?? {};
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string).trim() : "");
  const folder = Number(record.folderId);
  const ttl = Number(record.cacheTtlSeconds);
  return {
    url: text("url").replace(/\/+$/, ""),
    login: text("login"),
    apiKeySecretId: text("apiKeySecretId"),
    passwordSecretId: text("passwordSecretId"),
    folderId: Number.isInteger(folder) && folder > 0 ? folder : null,
    folderLabel: text("folderLabel") || null,
    cacheTtlSeconds: Number.isFinite(ttl) && ttl >= 0 ? Math.min(ttl, 3600) : DEFAULT_CACHE_TTL_SECONDS,
    versionCheckEnabled: record.versionCheckEnabled !== false,
    versionCheckAgentId: text("versionCheckAgentId") || null,
  };
}

/** Characters TeamPass escapes on write, or whitespace it trims. */
function needsEncoding(value: string) {
  return /[&<>"'\\]/.test(value) || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value);
}

function encodeValue(value: string, encoding: "plain" | "base64") {
  return encoding === "base64" ? Buffer.from(value, "utf8").toString("base64") : value;
}

function decodeValue(stored: string, encoding: "plain" | "base64") {
  return encoding === "base64" ? Buffer.from(stored, "base64").toString("utf8") : stored;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function isTeamPassMaterial(material: StoredSecretVersionMaterial | null | undefined): material is TeamPassItemMaterial {
  return Boolean(material && material.scheme === "teampass_item_v1" && Number.isInteger(Number(material.itemId)));
}

function describeItem(context: SecretProviderWriteContext | undefined, encoding: "plain" | "base64") {
  const lines = [
    "Managed by Paperclip. Edit the value from Paperclip so its agents keep working.",
    context ? `Paperclip secret key: ${context.secretKey}` : null,
    context ? `Paperclip company: ${context.companyId}` : null,
    encoding === "base64" ? "The password field holds the value encoded in base64." : null,
  ];
  return lines.filter(Boolean).join("\n");
}

export function createTeamPassProvider(deps: { fetch?: TeamPassFetch } = {}): SecretProviderModule & {
  listFolders(providerConfig: SecretProviderVaultRuntimeConfig): Promise<Array<{ id: number; path: string }>>;
  checkVersion(providerConfig: SecretProviderVaultRuntimeConfig): Promise<TeamPassVersionStatus>;
  writeStandaloneItem(input: {
    providerConfig: SecretProviderVaultRuntimeConfig;
    label: string;
    value: string;
    description: string;
  }): Promise<{ itemId: number }>;
} {
  const fetchImpl = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));

  async function clientFor(providerConfig: SecretProviderVaultRuntimeConfig | null | undefined, operation: string): Promise<{
    client: TeamPassClient;
    settings: TeamPassRuntimeSettings;
  }> {
    if (!providerConfig) {
      throw teamPassError("invalid_request", operation, "Pick a TeamPass vault for this secret.");
    }
    const settings = readTeamPassSettings(providerConfig.config);
    if (!settings.url || !settings.login || !settings.apiKeySecretId || !settings.passwordSecretId) {
      throw teamPassError("invalid_request", operation, "The TeamPass vault is missing its URL, service user or credentials.");
    }
    const resolve = providerConfig.resolveCredentialSecret;
    if (!resolve) {
      throw teamPassError("invalid_request", operation, "TeamPass credentials can't be read in this context.");
    }
    let apiKey: string;
    let password: string;
    try {
      [apiKey, password] = await Promise.all([
        resolve(settings.apiKeySecretId),
        resolve(settings.passwordSecretId),
      ]);
    } catch (cause) {
      throw teamPassError(
        "invalid_request",
        operation,
        "The TeamPass API key or password secret could not be read. They must be Paperclip-encrypted secrets of this company.",
        { cause },
      );
    }
    return {
      client: createTeamPassClient({ baseUrl: settings.url, login: settings.login, apiKey, password }, fetchImpl),
      settings,
    };
  }

  function cacheKey(providerConfig: SecretProviderVaultRuntimeConfig | null | undefined, itemId: number) {
    return `${providerConfig?.id ?? "none"}:${itemId}`;
  }

  async function writeVerified(input: {
    client: TeamPassClient;
    operation: string;
    itemId: number | null;
    folderId: number;
    label: string;
    value: string;
    context?: SecretProviderWriteContext;
  }): Promise<{ itemId: number; encoding: "plain" | "base64"; created: boolean }> {
    let encoding: "plain" | "base64" = needsEncoding(input.value) ? "base64" : "plain";
    let itemId = input.itemId;
    let created = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const stored = encodeValue(input.value, encoding);
      const description = describeItem(input.context, encoding);
      if (itemId === null) {
        try {
          itemId = await input.client.createItem({
            folderId: input.folderId,
            label: input.label,
            password: stored,
            description,
            tags: "paperclip",
          });
        } catch (error) {
          // TeamPass can refuse duplicate labels instance-wide; fall back to a
          // label that carries the Paperclip key.
          if ((error as { code?: string }).code !== "conflict" || !input.context) throw error;
          itemId = await input.client.createItem({
            folderId: input.folderId,
            label: `${input.label} (${input.context.secretKey})`,
            password: stored,
            description,
            tags: "paperclip",
          });
        }
        created = true;
      } else {
        await input.client.updateItem(itemId, { password: stored, description });
      }
      const readBack = await input.client.getItem(itemId);
      if (decodeValue(readBack.password, encoding) === input.value) {
        return { itemId, encoding, created };
      }
      if (encoding === "base64") break;
      encoding = "base64";
    }
    throw teamPassError(
      "provider_error",
      input.operation,
      "TeamPass stored a different value than the one sent. Check the folder's password complexity rules.",
    );
  }

  function prepared(input: {
    itemId: number;
    folderId: number | null;
    encoding: "plain" | "base64";
    created: boolean;
    value: string;
  }): PreparedSecretVersion {
    const material: TeamPassItemMaterial = {
      scheme: "teampass_item_v1",
      itemId: input.itemId,
      folderId: input.folderId,
      encoding: input.encoding,
      createdItem: input.created,
    };
    const valueSha256 = sha256(input.value);
    return {
      material,
      valueSha256,
      fingerprintSha256: valueSha256,
      externalRef: String(input.itemId),
      providerVersionRef: null,
    };
  }

  async function writeManaged(input: {
    value: string;
    externalRef?: string | null;
    context?: SecretProviderWriteContext;
    providerConfig?: SecretProviderVaultRuntimeConfig | null;
  }, operation: string): Promise<PreparedSecretVersion> {
    const { client, settings } = await clientFor(input.providerConfig, operation);
    const existingId = input.externalRef && /^\d+$/.test(input.externalRef.trim()) ? Number(input.externalRef.trim()) : null;
    if (existingId === null && !settings.folderId) {
      throw teamPassError("invalid_request", operation, "Choose the TeamPass folder for this vault first.");
    }
    const result = await writeVerified({
      client,
      operation,
      itemId: existingId,
      folderId: settings.folderId ?? 0,
      label: input.context?.secretName ?? input.context?.secretKey ?? "Paperclip secret",
      value: input.value,
      context: input.context,
    });
    valueCache.delete(cacheKey(input.providerConfig, result.itemId));
    return prepared({ ...result, folderId: settings.folderId, value: input.value });
  }

  async function checkVersion(providerConfig: SecretProviderVaultRuntimeConfig): Promise<TeamPassVersionStatus> {
    const { client } = await clientFor(providerConfig, "version.check");
    const [installed, latest] = await Promise.all([client.detectVersion(), fetchLatestTeamPassRelease(fetchImpl)]);
    return {
      installed,
      latest,
      updateAvailable: Boolean(installed && latest && compareTeamPassVersions(latest.version, installed) > 0),
    };
  }

  return {
    id: "teampass",

    descriptor() {
      return {
        id: "teampass",
        label: "TeamPass",
        requiresExternalRef: false,
        supportsManagedValues: true,
        supportsExternalReferences: true,
        supportsExternalValueWrites: true,
        configured: true,
      };
    },

    async validateConfig(input) {
      if (!input?.providerConfig) return { ok: true, warnings: [] };
      const settings = readTeamPassSettings(input.providerConfig.config);
      const warnings: string[] = [];
      if (!settings.folderId) warnings.push("Choose the TeamPass folder that receives this company's secrets.");
      return { ok: warnings.length === 0, warnings };
    },

    createSecret(input) {
      return writeManaged({ ...input, externalRef: null }, "item.create");
    },

    createVersion(input) {
      return writeManaged(input, "item.update");
    },

    updateExternalSecretValue(input) {
      return writeManaged(input, "item.update");
    },

    async linkExternalSecret(input) {
      const ref = input.externalRef.trim();
      if (!/^\d+$/.test(ref)) {
        throw teamPassError("invalid_request", "item.link", "A TeamPass reference is the item number shown in TeamPass.");
      }
      const { client } = await clientFor(input.providerConfig, "item.link");
      const item = await client.getItem(Number(ref));
      const material: TeamPassItemMaterial = {
        scheme: "teampass_item_v1",
        itemId: item.id,
        folderId: item.folderId || null,
        encoding: "plain",
        createdItem: false,
      };
      const fingerprint = sha256(`teampass:${input.providerConfig?.id ?? ""}:${item.id}`);
      return { material, valueSha256: fingerprint, fingerprintSha256: fingerprint, externalRef: String(item.id), providerVersionRef: null };
    },

    async resolveVersion(input) {
      // Versions written before a move to TeamPass stay readable from Paperclip's own storage.
      if (input.material?.scheme === "local_encrypted_v1") {
        return localEncryptedProvider.resolveVersion({ ...input, providerConfig: null });
      }
      const material = isTeamPassMaterial(input.material) ? input.material : null;
      const itemId = material ? Number(material.itemId) : Number(input.externalRef);
      if (!Number.isInteger(itemId) || itemId <= 0) {
        throw teamPassError("invalid_request", "item.get", "This secret has no TeamPass item reference.");
      }
      const settings = readTeamPassSettings(input.providerConfig?.config);
      const key = cacheKey(input.providerConfig, itemId);
      const cached = valueCache.get(key);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
      valueCache.delete(key);
      const { client } = await clientFor(input.providerConfig, "item.get");
      const item = await client.getItem(itemId);
      const value = decodeValue(item.password, material?.encoding ?? "plain");
      if (settings.cacheTtlSeconds > 0) {
        valueCache.set(key, { value, expiresAt: Date.now() + settings.cacheTtlSeconds * 1000 });
      }
      return value;
    },

    async deleteOrArchive(input) {
      const material = isTeamPassMaterial(input.material) ? input.material : null;
      // External references point at items Paperclip does not own; TeamPass keeps no
      // versions, so archiving an in-place update has nothing to undo.
      if (!material) return;
      if (input.mode === "archive" && !material.createdItem) return;
      valueCache.delete(cacheKey(input.providerConfig, Number(material.itemId)));
      if (!input.providerConfig) return;
      const { client } = await clientFor(input.providerConfig, "item.delete");
      await client.deleteItem(Number(material.itemId));
    },

    async discoverProviderConfigs(input): Promise<SecretProviderConfigDiscoveryPreviewResult> {
      const { client, settings } = await clientFor(input.providerConfig, "folder.list");
      const folders = await client.listFolders();
      const query = input.query?.trim().toLowerCase() ?? "";
      const matching = query ? folders.filter((folder) => folder.path.toLowerCase().includes(query)) : folders;
      return {
        provider: "teampass",
        nextToken: null,
        sampledSecretCount: 0,
        skippedForeignPaperclipSampleCount: 0,
        warnings: folders.length === 0 ? ["The service user can't see any TeamPass folder."] : [],
        candidates: matching.slice(0, 500).map((folder) => ({
          provider: "teampass",
          displayName: folder.path,
          config: {
            ...(input.providerConfig.config as Record<string, unknown>),
            url: settings.url,
            folderId: folder.id,
            folderLabel: folder.path,
          } as never,
          sampleCount: 0,
          samples: [],
          signals: {
            namespace: null,
            secretNamePrefix: null,
            environmentTag: null,
            ownerTag: null,
            kmsKeyId: null,
            hasKmsKey: false,
            sampleCount: 0,
            paperclipManagedSampleCount: 0,
            skippedForeignPaperclipSampleCount: 0,
          },
          warnings: [],
        })),
      };
    },

    async healthCheck(input) {
      if (!input?.providerConfig) {
        return {
          provider: "teampass",
          status: "ok",
          message: "Each company connects its own TeamPass as a vault.",
        };
      }
      try {
        const { client, settings } = await clientFor(input.providerConfig, "health");
        const folders = await client.listFolders();
        if (!settings.folderId) {
          return {
            provider: "teampass",
            status: "warn",
            message: "Connected. Choose the folder that receives this company's secrets.",
          };
        }
        const folder = folders.find((entry) => entry.id === settings.folderId);
        if (!folder) {
          return {
            provider: "teampass",
            status: "error",
            message: "The chosen TeamPass folder is gone or the service user can't see it.",
            warnings: ["Edit the vault and pick the folder again."],
          };
        }
        const version = await checkVersion(input.providerConfig).catch(() => null);
        const installed = version?.installed ? `TeamPass ${version.installed}` : "TeamPass";
        const details = {
          installedVersion: version?.installed ?? null,
          latestVersion: version?.latest?.version ?? null,
          updateAvailable: version?.updateAvailable ?? false,
          folder: folder.path,
        };
        if (version?.updateAvailable && version.latest) {
          return {
            provider: "teampass",
            status: "warn",
            message: `Working · ${installed} · version ${version.latest.version} is available`,
            warnings: [`Upgrade TeamPass to ${version.latest.version}: ${version.latest.url}`],
            details,
          };
        }
        return {
          provider: "teampass",
          status: "ok",
          message: `Working · ${installed}${version?.latest ? " (up to date)" : ""} · folder ${folder.path}`,
          details,
        };
      } catch (error) {
        return {
          provider: "teampass",
          status: "error",
          message: error instanceof Error ? error.message : "TeamPass could not be reached.",
        };
      }
    },

    async listFolders(providerConfig) {
      const { client } = await clientFor(providerConfig, "folder.list");
      return (await client.listFolders()).map((folder) => ({ id: folder.id, path: folder.path }));
    },

    checkVersion,

    async writeStandaloneItem(input) {
      const { client, settings } = await clientFor(input.providerConfig, "item.backup");
      if (!settings.folderId) {
        throw teamPassError("invalid_request", "item.backup", "Choose the TeamPass folder for this vault first.");
      }
      const result = await writeVerified({
        client,
        operation: "item.backup",
        itemId: null,
        folderId: settings.folderId,
        label: input.label,
        value: input.value,
      });
      await client.updateItem(result.itemId, {
        description: `${input.description}${result.encoding === "base64" ? "\nThe password field holds the value encoded in base64." : ""}`,
      });
      return { itemId: result.itemId };
    },
  };
}

export const teamPassProvider = createTeamPassProvider();
