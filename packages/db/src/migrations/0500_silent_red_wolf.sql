-- paperclip:migration-compat online_compatible: both columns are new, nullable jsonb with no default, NULL in every existing row, so the previous release keeps reading and writing companies and projects (it never selects them by name). ADD COLUMN without a default is catalog-only. IF NOT EXISTS keeps it idempotent if a later upstream merge renumbers this fork migration (ControleOnline #37).
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "default_execution_policy" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "default_execution_policy" jsonb;
