-- paperclip:migration-compat online_compatible: two new tables that no previous release reads or writes, so it keeps running unchanged while this one is rolled out. IF NOT EXISTS keeps it idempotent if a later upstream merge renumbers this fork migration (ControleOnline #130).
CREATE TABLE IF NOT EXISTS "storage_backend_state" (
	"singleton_key" text PRIMARY KEY DEFAULT 'default' NOT NULL,
	"active_provider" text,
	"migration" jsonb,
	"version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "storage_objects" (
	"object_key" text PRIMARY KEY NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"body" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
