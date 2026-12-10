import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@paperclipai/db";
import type { StorageProvider as StorageProviderId } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createDatabaseStorageProvider, createDrizzleObjectStore } from "../storage/database-provider.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createFallbackStorageProvider, getStorageRuntimeState } from "../storage/runtime.js";
import type { StorageProvider } from "../storage/types.js";
import { initStorageBackend, storageBackendService } from "./storage-backend.js";

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

// #130: the admin switch disk -> database -> disk against a real Postgres
// (storage_objects, storage_backend_state and assets from migration 0502).
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("storage backend migration against Postgres", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let diskDir: string;
  let disk: StorageProvider;
  let database: StorageProvider;
  const service = () => storageBackendService(db, {
    configuredProvider: "local_disk",
    providerFor: (id: StorageProviderId) => (id === "database" ? database : disk),
  });
  const objects: Record<string, string> = {
    "co-1/issues/a.txt": "first attachment",
    "co-1/issues/nested/b.md": "# second",
    "co-2/assets/c.bin": "x".repeat(200_000),
  };

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("storage-backend-postgres-");
    db = createDb(temporary.connectionString);
    diskDir = mkdtempSync(path.join(tmpdir(), "storage-backend-disk-"));
    disk = createLocalDiskStorageProvider(diskDir);
    database = createDatabaseStorageProvider(createDrizzleObjectStore(db));
    await initStorageBackend(db);
    for (const [objectKey, body] of Object.entries(objects)) {
      const buf = Buffer.from(body);
      await disk.putObject({ objectKey, body: buf, contentType: "text/plain", contentLength: buf.length });
    }
  }, 180_000);

  afterAll(async () => {
    await temporary?.cleanup();
    if (diskDir) rmSync(diskDir, { recursive: true, force: true });
  });

  async function readAll(provider: StorageProvider) {
    const out: Record<string, string> = {};
    for (const key of Object.keys(objects)) out[key] = await text((await provider.getObject({ objectKey: key })).stream);
    return out;
  }

  async function countRows(): Promise<number> {
    const rows = (await db.execute(sql`select count(*)::int as n from storage_objects`)) as unknown as Array<{ n: number }>;
    return rows[0]!.n;
  }

  it("moves disk -> database with disk as read fallback, then back to disk removing the database copies", async () => {
    expect((await service().getStatus()).activeProvider).toBe("local_disk");

    const toDatabase = await service().startMigration({ provider: "database" });
    await toDatabase.done;
    let status = await service().getStatus();
    expect(status.migration).toMatchObject({ status: "completed", from: "local_disk", to: "database", failed: 0, copied: 3 });
    expect(status.activeProvider).toBe("database");
    expect(getStorageRuntimeState()).toEqual({ activeProvider: "database", fallbackProvider: "local_disk" });
    expect(await countRows()).toBe(3);
    expect(await readAll(database)).toEqual(objects);

    // An object that only exists on the old backend still resolves.
    const late = Buffer.from("late");
    await disk.putObject({ objectKey: "co-1/late.txt", body: late, contentType: "text/plain", contentLength: late.length });
    const effective = createFallbackStorageProvider(database, disk);
    expect(await text((await effective.getObject({ objectKey: "co-1/late.txt" })).stream)).toBe("late");
    await disk.deleteObject({ objectKey: "co-1/late.txt" });

    await expect(service().startMigration({ provider: "database" })).rejects.toMatchObject({ status: 422 });

    // Drop the disk copies so the way back must really copy from Postgres.
    for (const key of Object.keys(objects)) await disk.deleteObject({ objectKey: key });
    const toDisk = await service().startMigration({ provider: "local_disk", removeSource: true });
    await toDisk.done;
    status = await service().getStatus();
    expect(status.migration).toMatchObject({ status: "completed", from: "database", to: "local_disk", failed: 0, removed: 3 });
    expect(status.activeProvider).toBe("local_disk");
    expect(await readAll(disk)).toEqual(objects);
    expect(await countRows()).toBe(0);
  }, 120_000);
});
