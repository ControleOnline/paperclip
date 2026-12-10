import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { and, asc, eq, gt, like, sql } from "drizzle-orm";
import { storageObjects, type Db } from "@paperclipai/db";
import type { StorageProvider, GetObjectResult, HeadObjectResult } from "./types.js";
import { badRequest, notFound } from "../errors.js";

/** One stored object as the `database` provider keeps it. */
export interface StoredObjectRow {
  objectKey: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  updatedAt: Date;
}

/**
 * The few queries the `database` provider needs. Kept as an interface so the
 * provider logic is testable without Postgres; `createDrizzleObjectStore`
 * is the production implementation.
 */
export interface ObjectStore {
  put(row: Omit<StoredObjectRow, "updatedAt"> & { body: Buffer }): Promise<void>;
  head(objectKey: string): Promise<StoredObjectRow | null>;
  /** Bytes [start, end] inclusive, or the whole body without a range. */
  read(objectKey: string, range?: { start: number; end: number }): Promise<Buffer | null>;
  delete(objectKey: string): Promise<void>;
  /** Keys after `after` (exclusive) that start with `prefix`, in key order. */
  list(prefix: string, after: string | undefined, limit: number): Promise<string[]>;
}

const LIST_PAGE_SIZE = 500;

function normalizeObjectKey(objectKey: string): string {
  const normalized = objectKey.replace(/\\/g, "/").trim();
  const parts = normalized.split("/").filter((part) => part.length > 0);
  if (!normalized || normalized.startsWith("/") || parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    throw badRequest("Invalid object key");
  }
  return parts.join("/");
}

async function readBody(body: Buffer | Readable, signal?: AbortSignal): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    signal?.throwIfAborted();
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function createDrizzleObjectStore(db: Db): ObjectStore {
  const columns = {
    objectKey: storageObjects.objectKey,
    contentType: storageObjects.contentType,
    byteSize: storageObjects.byteSize,
    sha256: storageObjects.sha256,
    updatedAt: storageObjects.updatedAt,
  };
  return {
    async put(row) {
      const now = new Date();
      await db
        .insert(storageObjects)
        .values({ ...row, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: storageObjects.objectKey,
          set: { contentType: row.contentType, byteSize: row.byteSize, sha256: row.sha256, body: row.body, updatedAt: now },
        });
    },
    async head(objectKey) {
      const rows = await db.select(columns).from(storageObjects).where(eq(storageObjects.objectKey, objectKey)).limit(1);
      return rows[0] ?? null;
    },
    async read(objectKey, range) {
      const body = range
        ? sql<Buffer>`substring(${storageObjects.body} from ${range.start + 1} for ${range.end - range.start + 1})`
        : sql<Buffer>`${storageObjects.body}`;
      const rows = await db
        .select({ body: body.mapWith((value: unknown) => (Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array))) })
        .from(storageObjects)
        .where(eq(storageObjects.objectKey, objectKey))
        .limit(1);
      return rows[0]?.body ?? null;
    },
    async delete(objectKey) {
      await db.delete(storageObjects).where(eq(storageObjects.objectKey, objectKey));
    },
    async list(prefix, after, limit) {
      const conditions = [like(storageObjects.objectKey, `${escapeLike(prefix)}%`)];
      if (after !== undefined) conditions.push(gt(storageObjects.objectKey, after));
      const rows = await db
        .select({ objectKey: storageObjects.objectKey })
        .from(storageObjects)
        .where(and(...conditions))
        .orderBy(asc(storageObjects.objectKey))
        .limit(limit);
      return rows.map((row) => row.objectKey);
    },
  };
}

/**
 * Storage provider that keeps object bytes in the instance's Postgres
 * database, so the database backup also covers attachments.
 */
export function createDatabaseStorageProvider(store: ObjectStore): StorageProvider {
  return {
    id: "database",

    async putObject(input) {
      const objectKey = normalizeObjectKey(input.objectKey);
      input.signal?.throwIfAborted();
      const body = await readBody(input.body, input.signal);
      if (body.length !== input.contentLength) {
        throw badRequest(`Object size mismatch: expected ${input.contentLength} bytes, received ${body.length}`);
      }
      await store.put({
        objectKey,
        contentType: input.contentType,
        byteSize: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
        body,
      });
    },

    async getObject(input): Promise<GetObjectResult> {
      const objectKey = normalizeObjectKey(input.objectKey);
      const head = await store.head(objectKey);
      if (!head) throw notFound("Object not found");
      const body = await store.read(objectKey, input.range);
      if (!body) throw notFound("Object not found");
      return {
        stream: Readable.from([body]),
        contentType: head.contentType,
        contentLength: body.length,
        etag: head.sha256,
        lastModified: head.updatedAt,
      };
    },

    async headObject(input): Promise<HeadObjectResult> {
      const head = await store.head(normalizeObjectKey(input.objectKey));
      if (!head) return { exists: false };
      return {
        exists: true,
        contentType: head.contentType,
        contentLength: head.byteSize,
        etag: head.sha256,
        lastModified: head.updatedAt,
      };
    },

    async deleteObject(input) {
      await store.delete(normalizeObjectKey(input.objectKey));
    },

    async listObjects(input) {
      const keys = await store.list(input.prefix, input.continuationToken, LIST_PAGE_SIZE);
      return {
        keys,
        ...(keys.length === LIST_PAGE_SIZE ? { continuationToken: keys[keys.length - 1] } : {}),
      };
    },
  };
}
