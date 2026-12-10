import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createDatabaseStorageProvider } from "./database-provider.js";
import { createMemoryObjectStore } from "./memory-object-store.test-helper.js";

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

describe("database storage provider", () => {
  it("stores, reads, ranges, heads and deletes objects", async () => {
    const store = createMemoryObjectStore();
    const provider = createDatabaseStorageProvider(store);
    const body = Buffer.from("hello attachment");

    await provider.putObject({ objectKey: "co/issues/a.txt", body, contentType: "text/plain", contentLength: body.length });

    expect(store.rows.get("co/issues/a.txt")?.sha256).toBe(createHash("sha256").update(body).digest("hex"));
    const read = await provider.getObject({ objectKey: "co/issues/a.txt" });
    expect(read.contentType).toBe("text/plain");
    expect(read.contentLength).toBe(body.length);
    expect(await text(read.stream)).toBe("hello attachment");

    const ranged = await provider.getObject({ objectKey: "co/issues/a.txt", range: { start: 6, end: 15 } });
    expect(await text(ranged.stream)).toBe("attachment");
    expect(ranged.contentLength).toBe(10);

    expect(await provider.headObject({ objectKey: "co/issues/a.txt" })).toMatchObject({ exists: true, contentLength: body.length });
    await provider.deleteObject({ objectKey: "co/issues/a.txt" });
    expect(await provider.headObject({ objectKey: "co/issues/a.txt" })).toEqual({ exists: false });
    await expect(provider.getObject({ objectKey: "co/issues/a.txt" })).rejects.toMatchObject({ status: 404 });
  });

  it("accepts streamed bodies and rejects a size that does not match", async () => {
    const provider = createDatabaseStorageProvider(createMemoryObjectStore());
    await provider.putObject({ objectKey: "co/s.bin", body: Readable.from([Buffer.from("ab"), Buffer.from("cd")]), contentType: "application/octet-stream", contentLength: 4 });
    expect(await text((await provider.getObject({ objectKey: "co/s.bin" })).stream)).toBe("abcd");

    await expect(
      provider.putObject({ objectKey: "co/bad.bin", body: Buffer.from("abc"), contentType: "text/plain", contentLength: 5 }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("rejects keys that escape their namespace", async () => {
    const provider = createDatabaseStorageProvider(createMemoryObjectStore());
    await expect(provider.headObject({ objectKey: "../etc/passwd" })).rejects.toMatchObject({ status: 400 });
    await expect(provider.headObject({ objectKey: "/abs" })).rejects.toMatchObject({ status: 400 });
  });

  it("lists keys by prefix", async () => {
    const provider = createDatabaseStorageProvider(createMemoryObjectStore());
    for (const key of ["a/1", "a/2", "b/1"]) {
      await provider.putObject({ objectKey: key, body: Buffer.from(key), contentType: "text/plain", contentLength: key.length });
    }
    expect((await provider.listObjects!({ prefix: "a/" })).keys).toEqual(["a/1", "a/2"]);
    expect((await provider.listObjects!({ prefix: "" })).continuationToken).toBeUndefined();
  });
});
