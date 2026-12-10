import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabaseStorageProvider } from "./database-provider.js";
import { createMemoryObjectStore } from "./memory-object-store.test-helper.js";
import { createLocalDiskStorageProvider } from "./local-disk-provider.js";
import { copyAllObjects, copyObjectVerified, removeVerifiedSourceObjects } from "./migration.js";
import { createFallbackStorageProvider } from "./runtime.js";
import type { StorageProvider } from "./types.js";

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function put(provider: StorageProvider, objectKey: string, content: string) {
  const body = Buffer.from(content);
  await provider.putObject({ objectKey, body, contentType: "text/plain", contentLength: body.length });
}

async function read(provider: StorageProvider, objectKey: string) {
  return text((await provider.getObject({ objectKey })).stream);
}

describe("storage migration between disk and database", () => {
  let dir: string;
  let disk: StorageProvider;
  let database: StorageProvider;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-storage-migration-"));
    disk = createLocalDiskStorageProvider(dir);
    database = createDatabaseStorageProvider(createMemoryObjectStore());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("copies every disk object into the database and verifies each copy", async () => {
    await put(disk, "co/issues/2026/a.txt", "first");
    await put(disk, "co/issues/2026/b.txt", "second");
    await put(disk, "other/logo.png", "logo");

    const progress: number[] = [];
    const result = await copyAllObjects({ source: disk, target: database, onProgress: (p) => { progress.push(p.copied); } });

    expect(result).toMatchObject({ total: 3, copied: 3, skipped: 0, failed: 0 });
    expect(result.verifiedKeys.sort()).toEqual(["co/issues/2026/a.txt", "co/issues/2026/b.txt", "other/logo.png"]);
    expect(await read(database, "co/issues/2026/b.txt")).toBe("second");
    expect(progress.at(-1)).toBe(3);
    // The source is untouched until an explicit cleanup.
    expect(await read(disk, "co/issues/2026/a.txt")).toBe("first");
  });

  it("copies database objects back to disk", async () => {
    await put(database, "co/x/1.txt", "one");
    await put(database, "co/x/2.txt", "two");

    const result = await copyAllObjects({ source: database, target: disk });

    expect(result).toMatchObject({ total: 2, copied: 2, failed: 0 });
    expect(await read(disk, "co/x/2.txt")).toBe("two");
  });

  it("is idempotent: a rerun skips objects already copied", async () => {
    await put(disk, "co/a.txt", "same");
    await copyAllObjects({ source: disk, target: database });
    await put(disk, "co/b.txt", "new");

    const rerun = await copyAllObjects({ source: disk, target: database });

    expect(rerun).toMatchObject({ total: 2, copied: 1, skipped: 1, failed: 0 });
  });

  it("recopies an object whose target copy differs", async () => {
    await put(disk, "co/a.txt", "right");
    await put(database, "co/a.txt", "wrong");

    expect(await copyObjectVerified(disk, database, "co/a.txt")).toBe("copied");
    expect(await read(database, "co/a.txt")).toBe("right");
  });

  it("fails an object whose copy cannot be verified and keeps going", async () => {
    await put(disk, "co/a.txt", "good");
    await put(disk, "co/b.txt", "bad");
    const corrupting: StorageProvider = {
      ...database,
      async putObject(input) {
        const body = input.objectKey === "co/b.txt" ? Buffer.from("xxx") : (input.body as Buffer);
        await database.putObject({ ...input, body, contentLength: body.length });
      },
    };

    const result = await copyAllObjects({ source: disk, target: corrupting });

    expect(result).toMatchObject({ total: 2, copied: 1, failed: 1 });
    expect(result.failures[0]).toMatchObject({ objectKey: "co/b.txt" });
    expect(result.verifiedKeys).toEqual(["co/a.txt"]);
  });

  it("removes from the source only objects the target holds", async () => {
    await put(disk, "co/a.txt", "copied");
    await put(disk, "co/b.txt", "not copied");
    await put(database, "co/a.txt", "copied");

    const removed = await removeVerifiedSourceObjects({ source: disk, target: database, keys: ["co/a.txt", "co/b.txt"] });

    expect(removed).toBe(1);
    expect((await disk.headObject({ objectKey: "co/a.txt" })).exists).toBe(false);
    expect(await read(disk, "co/b.txt")).toBe("not copied");
  });

  it("reads through to the previous backend until an object is copied", async () => {
    await put(disk, "co/late.txt", "late upload");
    const service = createFallbackStorageProvider(database, disk);

    expect(await read(service, "co/late.txt")).toBe("late upload");
    expect((await service.headObject({ objectKey: "co/late.txt" })).exists).toBe(true);

    await put(service, "co/new.txt", "new");
    expect(await read(database, "co/new.txt")).toBe("new");
    expect((await disk.headObject({ objectKey: "co/new.txt" })).exists).toBe(false);
  });

  it("lists disk objects without temporary upload files", async () => {
    await put(disk, "co/a.txt", "a");
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "co"), { recursive: true });
    await writeFile(path.join(dir, "co", "b.txt.tmp-1700000000000-abc123"), "partial");

    expect((await disk.listObjects!({ prefix: "" })).keys).toEqual(["co/a.txt"]);
  });
});
