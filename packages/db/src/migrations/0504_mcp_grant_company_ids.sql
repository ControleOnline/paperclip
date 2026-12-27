-- paperclip:migration-compat online_compatible: adds a NOT NULL jsonb column with a constant default ('[]'), which PostgreSQL 11+ adds catalog-only, then backfills the small mcp_oauth_grants table (one row per assistant connection) once. The previous release never selects company_ids by name; its inserts receive '[]', which the new release reads as "only the grant's company_id" (never wider). Backfilled multi-company grants are pinned back to company_scope 'single' so the previous release, if still running, can only narrow access, never widen it. IF NOT EXISTS / '[]' guards keep it idempotent if a later upstream merge renumbers this fork migration (ControleOnline #167).
ALTER TABLE "mcp_oauth_grants" ADD COLUMN IF NOT EXISTS "company_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- Single-company grants: the explicit list is exactly the consented company.
UPDATE "mcp_oauth_grants" SET "company_ids" = jsonb_build_array("company_id"::text)
WHERE "company_ids" = '[]'::jsonb AND "company_scope" <> 'memberships';--> statement-breakpoint
-- `memberships` grants: freeze the companies the person was an active member of
-- right now (non-archived), always including the grant's own company. Later
-- memberships are not added; access is still rechecked live on every call.
UPDATE "mcp_oauth_grants" AS g SET "company_ids" = (
  SELECT jsonb_agg(ids.company_id ORDER BY ids.company_id)
  FROM (
    SELECT g."company_id"::text AS company_id
    UNION
    SELECT m."company_id"::text
    FROM "company_memberships" m
    INNER JOIN "companies" c ON c."id" = m."company_id"
    WHERE m."principal_type" = 'user' AND m."principal_id" = g."user_id"
      AND m."status" = 'active' AND c."status" <> 'archived'
  ) AS ids
), "company_scope" = 'single'
WHERE g."company_ids" = '[]'::jsonb AND g."company_scope" = 'memberships';
