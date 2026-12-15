-- paperclip:migration-compat online_compatible: adds an index on a small table that no previous release depends on; IF NOT EXISTS keeps it idempotent if a later upstream merge renumbers this fork migration (ControleOnline/paperclip#113).
CREATE INDEX IF NOT EXISTS "agents_company_last_heartbeat_idx" ON "agents" USING btree ("company_id","last_heartbeat_at");
