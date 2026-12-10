import type { StorageProvider } from "../constants.js";

export type StorageMigrationStatus = "running" | "completed" | "failed";

/** The last move of stored objects between storage backends. */
export interface StorageBackendMigrationState {
  status: StorageMigrationStatus;
  from: StorageProvider;
  to: StorageProvider;
  /** Delete each object from `from` once the switch is done and its copy is verified. */
  removeSource: boolean;
  total: number;
  copied: number;
  skipped: number;
  failed: number;
  removed: number;
  failures: Array<{ objectKey: string; error: string }>;
  error: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface StorageBackendStatus {
  /** Provider named by the config file or env. */
  configuredProvider: StorageProvider;
  /** Provider in use: the admin's choice once set, otherwise the configured one. */
  activeProvider: StorageProvider;
  /** Providers an instance admin can switch to on this instance. */
  selectableProviders: StorageProvider[];
  migration: StorageBackendMigrationState | null;
}

export interface StartStorageMigrationRequest {
  provider: StorageProvider;
  removeSource?: boolean;
}
