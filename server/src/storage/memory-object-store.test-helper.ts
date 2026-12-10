import type { ObjectStore, StoredObjectRow } from "./database-provider.js";

/** In-memory stand-in for the storage_objects table. */
export function createMemoryObjectStore(): ObjectStore & { rows: Map<string, StoredObjectRow & { body: Buffer }> } {
  const rows = new Map<string, StoredObjectRow & { body: Buffer }>();
  return {
    rows,
    async put(row) {
      rows.set(row.objectKey, { ...row, body: Buffer.from(row.body), updatedAt: new Date() });
    },
    async head(objectKey) {
      const row = rows.get(objectKey);
      if (!row) return null;
      const { body: _body, ...meta } = row;
      return meta;
    },
    async read(objectKey, range) {
      const row = rows.get(objectKey);
      if (!row) return null;
      return range ? row.body.subarray(range.start, range.end + 1) : row.body;
    },
    async delete(objectKey) {
      rows.delete(objectKey);
    },
    async list(prefix, after, limit) {
      return [...rows.keys()]
        .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort()
        .slice(0, limit);
    },
  };
}
