import { loadConfig, type Config } from "../config.js";
import { createStorageProviderFromConfig } from "./provider-registry.js";
import { createStorageService } from "./service.js";
import { createFallbackStorageProvider, getStorageRuntimeDb, getStorageRuntimeState, refreshStorageRuntimeStateIfStale } from "./runtime.js";
import type { StorageService } from "./types.js";

let cachedStorageService: StorageService | null = null;
let cachedSignature: string | null = null;

/** The provider in use: the admin's choice when set, otherwise the config's. */
export function effectiveStorageProvider(config: Config): Config["storageProvider"] {
  const { activeProvider } = getStorageRuntimeState();
  if (activeProvider === "database" && !getStorageRuntimeDb()) return config.storageProvider;
  return activeProvider ?? config.storageProvider;
}

function signatureForConfig(config: Config): string {
  const runtime = getStorageRuntimeState();
  return JSON.stringify({
    provider: effectiveStorageProvider(config),
    fallback: runtime.fallbackProvider,
    hasDb: getStorageRuntimeDb() !== null,
    localDisk: config.storageLocalDiskBaseDir,
    s3Bucket: config.storageS3Bucket,
    s3Region: config.storageS3Region,
    s3Endpoint: config.storageS3Endpoint,
    s3Prefix: config.storageS3Prefix,
    s3ForcePathStyle: config.storageS3ForcePathStyle,
  });
}

export function createStorageServiceFromConfig(config: Config): StorageService {
  const active = effectiveStorageProvider(config);
  const primary = createStorageProviderFromConfig(config, active);
  const { fallbackProvider } = getStorageRuntimeState();
  if (!fallbackProvider || fallbackProvider === active || (fallbackProvider === "database" && !getStorageRuntimeDb())) {
    return createStorageService(primary);
  }
  return createStorageService(createFallbackStorageProvider(primary, createStorageProviderFromConfig(config, fallbackProvider)));
}

export function getStorageService(): StorageService {
  refreshStorageRuntimeStateIfStale();
  const config = loadConfig();
  const signature = signatureForConfig(config);
  if (!cachedStorageService || cachedSignature !== signature) {
    cachedStorageService = createStorageServiceFromConfig(config);
    cachedSignature = signature;
  }
  return cachedStorageService;
}

export type { StorageService, PutFileResult } from "./types.js";
