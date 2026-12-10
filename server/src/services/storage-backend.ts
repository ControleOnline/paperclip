import { eq, sql } from "drizzle-orm";
import type {
  StorageBackendMigrationState,
  StorageBackendStatus,
  StorageProvider as StorageProviderId,
} from "@paperclipai/shared";
import { assets, storageBackendState, type Db } from "@paperclipai/db";
import { loadConfig } from "../config.js";
import { conflict, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { createStorageProviderFromConfig } from "../storage/provider-registry.js";
import {
  STORAGE_BACKEND_SINGLETON_KEY,
  refreshStorageRuntimeState,
  registerStorageDatabase,
} from "../storage/runtime.js";
import { copyAllObjects, removeVerifiedSourceObjects } from "../storage/migration.js";
import type { StorageProvider } from "../storage/types.js";

const PROGRESS_WRITE_INTERVAL_MS = 1_000;

/** Backends an admin can pick. S3 only when the config already points at a bucket. */
function selectableProviders(configured: StorageProviderId): StorageProviderId[] {
  const providers: StorageProviderId[] = ["local_disk", "database"];
  if (configured === "s3") providers.unshift("s3");
  return providers;
}

let running: Promise<void> | null = null;

export interface StorageBackendServiceOptions {
  /** Test hook: build providers without the config file. */
  providerFor?: (id: StorageProviderId) => StorageProvider;
  /** Test hook: the provider the instance would use with no admin override. */
  configuredProvider?: StorageProviderId;
}

export function storageBackendService(db: Db, options: StorageBackendServiceOptions = {}) {
  const configuredProvider = () => options.configuredProvider ?? loadConfig().storageProvider;
  const providerFor = (id: StorageProviderId) =>
    options.providerFor ? options.providerFor(id) : createStorageProviderFromConfig(loadConfig(), id);

  async function readRow() {
    const rows = await db
      .select()
      .from(storageBackendState)
      .where(eq(storageBackendState.singletonKey, STORAGE_BACKEND_SINGLETON_KEY))
      .limit(1);
    return rows[0] ?? null;
  }

  async function writeState(patch: { activeProvider?: StorageProviderId | null; migration?: StorageBackendMigrationState | null }) {
    const now = new Date();
    await db
      .insert(storageBackendState)
      .values({
        singletonKey: STORAGE_BACKEND_SINGLETON_KEY,
        activeProvider: patch.activeProvider ?? null,
        migration: (patch.migration ?? null) as Record<string, unknown> | null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: storageBackendState.singletonKey,
        set: {
          ...(patch.activeProvider !== undefined ? { activeProvider: patch.activeProvider } : {}),
          ...(patch.migration !== undefined ? { migration: patch.migration as Record<string, unknown> | null } : {}),
          version: sql`${storageBackendState.version} + 1`,
          updatedAt: now,
        },
      });
    await refreshStorageRuntimeState(db);
  }

  async function activeProvider(): Promise<StorageProviderId> {
    const row = await readRow();
    return (row?.activeProvider as StorageProviderId | null | undefined) ?? configuredProvider();
  }

  async function getStatus(): Promise<StorageBackendStatus> {
    const row = await readRow();
    const configured = configuredProvider();
    return {
      configuredProvider: configured,
      activeProvider: await activeProvider(),
      selectableProviders: selectableProviders(configured),
      migration: (row?.migration ?? null) as StorageBackendMigrationState | null,
    };
  }

  async function run(state: StorageBackendMigrationState): Promise<void> {
    let current = { ...state };
    let lastWrite = 0;
    const save = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastWrite < PROGRESS_WRITE_INTERVAL_MS) return;
      lastWrite = now;
      current = { ...current, updatedAt: new Date(now).toISOString() };
      await writeState({ migration: current });
    };
    try {
      const source = providerFor(current.from);
      const target = providerFor(current.to);

      // 1. Copy and verify everything while the source stays active.
      const first = await copyAllObjects({
        source,
        target,
        onProgress: async (progress) => {
          current = { ...current, total: progress.total, copied: progress.copied, skipped: progress.skipped, failed: progress.failed };
          await save();
        },
      });
      current = { ...current, failures: first.failures };
      if (first.failed > 0) {
        current = {
          ...current,
          status: "failed",
          error: `${first.failed} object(s) could not be copied; the active backend was not changed`,
          finishedAt: new Date().toISOString(),
        };
        await save(true);
        return;
      }

      // 2. Switch. The source stays as a read fallback (runtime state reads `from`).
      await writeState({ activeProvider: current.to, migration: { ...current, updatedAt: new Date().toISOString() } });
      await db.update(assets).set({ provider: current.to, updatedAt: new Date() })
        .where(eq(assets.provider, current.from));

      // 3. Catch objects the source received between the listing and the switch.
      const catchUp = await copyAllObjects({ source, target });
      const verifiedKeys = [...new Set([...first.verifiedKeys, ...catchUp.verifiedKeys])];
      current = {
        ...current,
        total: Math.max(current.total, catchUp.total),
        copied: current.copied + catchUp.copied,
        failed: catchUp.failed,
        failures: catchUp.failures,
      };

      // 4. Optional cleanup of the source, only for verified copies.
      if (current.removeSource && catchUp.failed === 0) {
        current = { ...current, removed: await removeVerifiedSourceObjects({ source, target, keys: verifiedKeys }) };
      }

      current = {
        ...current,
        status: catchUp.failed > 0 ? "failed" : "completed",
        error: catchUp.failed > 0
          ? `${catchUp.failed} object(s) written during the migration could not be copied; they still resolve from ${current.from}`
          : null,
        finishedAt: new Date().toISOString(),
      };
      await save(true);
    } catch (error) {
      logger.error({ err: error, from: current.from, to: current.to }, "Storage backend migration failed");
      current = {
        ...current,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        finishedAt: new Date().toISOString(),
      };
      await save(true).catch(() => undefined);
    }
  }

  function launch(state: StorageBackendMigrationState): Promise<void> {
    const job = run(state).finally(() => {
      if (running === job) running = null;
    });
    running = job;
    return job;
  }

  return {
    getStatus,

    /**
     * Starts moving every stored object to `provider`. Returns at once with
     * the running state; the UI polls `getStatus` for progress. A rerun after a
     * failure or a restart skips objects already copied.
     */
    async startMigration(input: { provider: StorageProviderId; removeSource?: boolean }): Promise<{
      status: StorageBackendStatus;
      done: Promise<void>;
    }> {
      const configured = configuredProvider();
      if (!selectableProviders(configured).includes(input.provider)) {
        throw unprocessable(`Storage provider ${input.provider} is not available on this instance`);
      }
      // A "running" row with no job in this process is a run a restart cut
      // short; starting again resumes it, since copies are idempotent.
      if (running) throw conflict("A storage migration is already running");
      const row = await readRow();
      const previous = row?.migration as StorageBackendMigrationState | null | undefined;
      let from = await activeProvider();
      if (from === input.provider) {
        // Retrying a move that already switched but could not copy every late
        // object: copy again from the provider it moved away from.
        if (previous && previous.status !== "completed" && previous.to === input.provider && previous.from !== input.provider) {
          from = previous.from;
        } else {
          throw unprocessable(`Storage is already using ${input.provider}`);
        }
      }
      const now = new Date().toISOString();
      const state: StorageBackendMigrationState = {
        status: "running",
        from,
        to: input.provider,
        removeSource: input.removeSource === true,
        total: 0,
        copied: 0,
        skipped: 0,
        failed: 0,
        removed: 0,
        failures: [],
        error: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      await writeState({ migration: state });
      const done = launch(state);
      return { status: await getStatus(), done };
    },

    /** Resumes a migration a restart interrupted (copies are idempotent). */
    async resumeIfInterrupted(): Promise<Promise<void> | null> {
      if (running) return null;
      const row = await readRow();
      const state = row?.migration as StorageBackendMigrationState | null | undefined;
      if (state?.status !== "running") return null;
      logger.info({ from: state.from, to: state.to }, "Resuming interrupted storage backend migration");
      return launch(state);
    },
  };
}

/** Boot hook: registers the database for storage and resumes an interrupted migration. */
export async function initStorageBackend(db: Db): Promise<void> {
  await registerStorageDatabase(db);
  try {
    await storageBackendService(db).resumeIfInterrupted();
  } catch (error) {
    logger.warn({ err: error }, "Could not check for an interrupted storage migration");
  }
}
