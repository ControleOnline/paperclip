import { pgTable, text, bigint, timestamp, integer, jsonb, customType } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * Object bytes for the `database` storage provider. The key is the same
 * company-prefixed object key the other providers use, so assets, logos and
 * attachments keep their keys when the instance moves between backends.
 */
export const storageObjects = pgTable("storage_objects", {
  objectKey: text("object_key").primaryKey(),
  contentType: text("content_type").notNull(),
  byteSize: bigint("byte_size", { mode: "number" }).notNull(),
  sha256: text("sha256").notNull(),
  body: bytea("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Singleton row with the storage backend the instance admin selected (it
 * overrides the config file once set) and the state of the last migration
 * between backends.
 */
export const storageBackendState = pgTable("storage_backend_state", {
  singletonKey: text("singleton_key").primaryKey().default("default"),
  activeProvider: text("active_provider"),
  migration: jsonb("migration").$type<Record<string, unknown>>(),
  version: integer("version").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
