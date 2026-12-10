import type { StorageProvider as StorageProviderId } from "@paperclipai/shared";
import type { StorageConfig } from "./config.js";
import type { StorageProvider } from "./types.js";
import { createLocalDiskStorageProvider } from "./local-disk-provider.js";
import { createS3StorageProvider } from "./s3-provider.js";
import { createDatabaseStorageProvider, createDrizzleObjectStore } from "./database-provider.js";
import { getStorageRuntimeDb } from "./runtime.js";

/**
 * Builds the provider named by `providerId` (the config's provider when
 * omitted). `database` needs the server's database, registered at boot.
 */
export function createStorageProviderFromConfig(config: StorageConfig, providerId: StorageProviderId = config.storageProvider): StorageProvider {
  if (providerId === "local_disk") {
    return createLocalDiskStorageProvider(config.storageLocalDiskBaseDir);
  }

  if (providerId === "database") {
    const db = getStorageRuntimeDb();
    if (!db) throw new Error("The database storage provider needs the server database; it is not registered yet");
    return createDatabaseStorageProvider(createDrizzleObjectStore(db));
  }

  return createS3StorageProvider({
    bucket: config.storageS3Bucket,
    region: config.storageS3Region,
    endpoint: config.storageS3Endpoint,
    prefix: config.storageS3Prefix,
    forcePathStyle: config.storageS3ForcePathStyle,
  });
}
