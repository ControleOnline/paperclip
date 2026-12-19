import { eq } from "drizzle-orm";
import { STORAGE_PROVIDERS, type StorageProvider as StorageProviderId } from "@paperclipai/shared";
import { storageBackendState, type Db } from "@paperclipai/db";
import type { StorageProvider } from "./types.js";

/**
 * Runtime storage-backend state shared by `getStorageService()`.
 *
 * The config file (or env) names the default provider. Once an instance admin
 * picks a backend, `storage_backend_state.active_provider` overrides it, and
 * the provider a migration copied from stays as a read fallback, so an object
 * written to the old backend late in a migration still resolves.
 */
export interface StorageRuntimeState {
  activeProvider: StorageProviderId | null;
  fallbackProvider: StorageProviderId | null;
}

export const STORAGE_BACKEND_SINGLETON_KEY = "default";
/** A backend switch another server process made is picked up within this long of the next storage use. */
const STALE_AFTER_MS = 5_000;

let runtimeDb: Db | null = null;
let state: StorageRuntimeState = { activeProvider: null, fallbackProvider: null };
let refreshedAt = 0;
let refreshing: Promise<unknown> | null = null;

function asProviderId(value: unknown): StorageProviderId | null {
  return typeof value === "string" && (STORAGE_PROVIDERS as readonly string[]).includes(value)
    ? (value as StorageProviderId)
    : null;
}

export function getStorageRuntimeDb(): Db | null {
  return runtimeDb;
}

export function getStorageRuntimeState(): StorageRuntimeState {
  return state;
}

/** Test and in-process hook: replace the cached state directly. */
export function setStorageRuntimeState(next: StorageRuntimeState): void {
  state = { ...next };
}

export async function refreshStorageRuntimeState(db: Db | null = runtimeDb): Promise<StorageRuntimeState> {
  if (!db) return state;
  refreshedAt = Date.now();
  const rows = await db
    .select({ activeProvider: storageBackendState.activeProvider, migration: storageBackendState.migration })
    .from(storageBackendState)
    .where(eq(storageBackendState.singletonKey, STORAGE_BACKEND_SINGLETON_KEY))
    .limit(1);
  const row = rows[0];
  const migration = (row?.migration ?? null) as { from?: unknown } | null;
  state = {
    activeProvider: asProviderId(row?.activeProvider),
    fallbackProvider: asProviderId(migration?.from),
  };
  return state;
}

/**
 * Registers the server's database for the `database` provider and the admin
 * backend override and loads the current state. This process refreshes the
 * state itself on every backend write; a switch made by another server
 * process is picked up on use (see `refreshStorageRuntimeStateIfStale`), so an
 * idle server issues no storage queries.
 */
export async function registerStorageDatabase(db: Db): Promise<void> {
  runtimeDb = db;
  await refreshStorageRuntimeState(db).catch(() => undefined);
}

/**
 * Called when storage is used: re-reads the backend state in the background
 * once the cached copy is older than a few seconds. No timer polls it.
 */
export function refreshStorageRuntimeStateIfStale(): void {
  const db = runtimeDb;
  if (!db || refreshing || Date.now() - refreshedAt < STALE_AFTER_MS) return;
  refreshing = refreshStorageRuntimeState(db)
    .catch(() => undefined)
    .finally(() => { refreshing = null; });
}

function isNotFound(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 404;
}

/**
 * Writes go to `primary`; reads fall back to `secondary` when `primary` does
 * not have the object. Deletes remove the object from both.
 */
export function createFallbackStorageProvider(primary: StorageProvider, secondary: StorageProvider): StorageProvider {
  return {
    id: primary.id,
    ...(primary.immutableObjectNamespace ? { immutableObjectNamespace: primary.immutableObjectNamespace } : {}),
    putObject: (input) => primary.putObject(input),
    async getObject(input) {
      try {
        return await primary.getObject(input);
      } catch (error) {
        if (!isNotFound(error)) throw error;
        return secondary.getObject(input);
      }
    },
    async headObject(input) {
      const head = await primary.headObject(input);
      if (head.exists) return head;
      return secondary.headObject(input);
    },
    async deleteObject(input) {
      await primary.deleteObject(input);
      await secondary.deleteObject(input);
    },
    ...(primary.putObjectConditional ? { putObjectConditional: primary.putObjectConditional.bind(primary) } : {}),
    ...(primary.listObjects ? { listObjects: primary.listObjects.bind(primary) } : {}),
    ...(primary.abortIncompleteUploads ? { abortIncompleteUploads: primary.abortIncompleteUploads.bind(primary) } : {}),
  };
}
