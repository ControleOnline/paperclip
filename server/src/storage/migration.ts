import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type { StorageProvider } from "./types.js";

export interface StorageMigrationProgress {
  total: number;
  copied: number;
  skipped: number;
  failed: number;
  currentKey?: string;
}

export interface StorageMigrationFailure {
  objectKey: string;
  error: string;
}

export interface CopyObjectsResult extends StorageMigrationProgress {
  failures: StorageMigrationFailure[];
  /** Keys present and verified in the target after this pass. */
  verifiedKeys: string[];
}

const MAX_RECORDED_FAILURES = 50;

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function sha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

export async function listAllObjectKeys(provider: StorageProvider, signal?: AbortSignal): Promise<string[]> {
  if (!provider.listObjects) throw new Error(`Storage provider ${provider.id} cannot list its objects`);
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await provider.listObjects({ prefix: "", continuationToken, signal });
    keys.push(...page.keys);
    continuationToken = page.continuationToken;
  } while (continuationToken);
  return keys;
}

/**
 * Copies one object and proves the copy: the target must return the same
 * size and SHA-256 as the source. An object the target already holds with the
 * same bytes is skipped, so a rerun after a crash resumes where it stopped.
 */
export async function copyObjectVerified(
  source: StorageProvider,
  target: StorageProvider,
  objectKey: string,
  signal?: AbortSignal,
): Promise<"copied" | "skipped"> {
  const from = await source.getObject({ objectKey, signal });
  const body = await readAll(from.stream);
  const expectedHash = sha256(body);
  const contentType = from.contentType ?? "application/octet-stream";

  const existing = await target.headObject({ objectKey, signal });
  if (existing.exists && existing.contentLength === body.length) {
    const current = await readAll((await target.getObject({ objectKey, signal })).stream);
    if (sha256(current) === expectedHash) return "skipped";
  }

  await target.putObject({ objectKey, body, contentType, contentLength: body.length, signal });
  const written = await readAll((await target.getObject({ objectKey, signal })).stream);
  if (written.length !== body.length || sha256(written) !== expectedHash) {
    throw new Error(`Verification failed for ${objectKey}: the target copy differs from the source`);
  }
  return "copied";
}

/** Copies every object of `source` into `target`, verifying each copy. */
export async function copyAllObjects(input: {
  source: StorageProvider;
  target: StorageProvider;
  signal?: AbortSignal;
  onProgress?: (progress: StorageMigrationProgress) => void | Promise<void>;
}): Promise<CopyObjectsResult> {
  const keys = await listAllObjectKeys(input.source, input.signal);
  const result: CopyObjectsResult = { total: keys.length, copied: 0, skipped: 0, failed: 0, failures: [], verifiedKeys: [] };
  await input.onProgress?.({ total: result.total, copied: 0, skipped: 0, failed: 0 });
  for (const objectKey of keys) {
    input.signal?.throwIfAborted();
    try {
      const outcome = await copyObjectVerified(input.source, input.target, objectKey, input.signal);
      if (outcome === "copied") result.copied += 1;
      else result.skipped += 1;
      result.verifiedKeys.push(objectKey);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      result.failed += 1;
      if (result.failures.length < MAX_RECORDED_FAILURES) {
        result.failures.push({ objectKey, error: error instanceof Error ? error.message : String(error) });
      }
    }
    await input.onProgress?.({
      total: result.total,
      copied: result.copied,
      skipped: result.skipped,
      failed: result.failed,
      currentKey: objectKey,
    });
  }
  return result;
}

/**
 * Deletes from `source` only the keys the target holds with the same size.
 * Called after the switch, for keys a copy pass already verified.
 */
export async function removeVerifiedSourceObjects(input: {
  source: StorageProvider;
  target: StorageProvider;
  keys: string[];
  signal?: AbortSignal;
}): Promise<number> {
  let removed = 0;
  for (const objectKey of input.keys) {
    input.signal?.throwIfAborted();
    const [sourceHead, targetHead] = await Promise.all([
      input.source.headObject({ objectKey, signal: input.signal }),
      input.target.headObject({ objectKey, signal: input.signal }),
    ]);
    if (!sourceHead.exists || !targetHead.exists) continue;
    if (sourceHead.contentLength !== undefined && sourceHead.contentLength !== targetHead.contentLength) continue;
    await input.source.deleteObject({ objectKey, signal: input.signal });
    removed += 1;
  }
  return removed;
}
