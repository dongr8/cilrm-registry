-- CILRMNG Registry hardening migration (2026-12-30)
-- Adds durable audit metadata, immutable workbook source retention,
-- optimistic record versions and the offline idempotency ledger.
--
-- SAFETY: Do not run this against a live database until:
--   1. a verified vault/DB backup exists, and
--   2. the owner has approved the migration.
--
-- Every statement is additive and idempotent (safe to re-run). No existing
-- row is deleted and no existing column is altered destructively.

BEGIN;

-- 1. Durable audit trail metadata -------------------------------------------------
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_email text NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_role text NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS result text NOT NULL DEFAULT 'success';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS resource_type text NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS resource_id text NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata jsonb;

CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs (created_at);
CREATE INDEX IF NOT EXISTS audit_logs_actor_idx ON audit_logs (actor_id);
CREATE INDEX IF NOT EXISTS audit_logs_resource_idx ON audit_logs (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS audit_logs_result_idx ON audit_logs (result);

-- 2. Import provenance + idempotency + row errors ---------------------------------
ALTER TABLE imports ADD COLUMN IF NOT EXISTS batch_key text;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS file_hash text NOT NULL DEFAULT '';
ALTER TABLE imports ADD COLUMN IF NOT EXISTS file_size integer NOT NULL DEFAULT 0;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS mime_type text NOT NULL DEFAULT '';
ALTER TABLE imports ADD COLUMN IF NOT EXISTS error_details jsonb;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS completed_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS imports_batch_key_unique ON imports (batch_key);
CREATE INDEX IF NOT EXISTS imports_created_idx ON imports (created_at);

CREATE TABLE IF NOT EXISTS import_sources (
  id serial PRIMARY KEY,
  import_id integer NOT NULL,
  file_name text NOT NULL,
  mime_type text NOT NULL DEFAULT 'application/octet-stream',
  size_bytes integer NOT NULL DEFAULT 0,
  sha256 text NOT NULL,
  content_base64 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS import_sources_import_unique ON import_sources (import_id);
CREATE INDEX IF NOT EXISTS import_sources_sha_idx ON import_sources (sha256);

-- 3. Optimistic concurrency version on members ------------------------------------
ALTER TABLE members ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- 4. Offline / retry idempotency ledger -------------------------------------------
CREATE TABLE IF NOT EXISTS sync_operations (
  id serial PRIMARY KEY,
  op_id text NOT NULL,
  admin_id integer,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'processing',
  result jsonb,
  resource_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS sync_operations_op_id_unique ON sync_operations (op_id);
CREATE INDEX IF NOT EXISTS sync_operations_created_idx ON sync_operations (created_at);

COMMIT;
