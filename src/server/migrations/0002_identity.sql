ALTER TABLE projects ADD COLUMN IF NOT EXISTS source_project_id text
;

UPDATE projects SET source_project_id = id WHERE source_project_id IS NULL
;

ALTER TABLE projects ALTER COLUMN source_project_id SET NOT NULL
;

ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_source_unique
;

ALTER TABLE projects ADD CONSTRAINT projects_source_unique UNIQUE (source_service, source_tenant, source_project_id)
;

ALTER TABLE connections ADD COLUMN IF NOT EXISTS verified_scopes text[] NOT NULL DEFAULT '{}'
;

ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS connection_generation integer NOT NULL DEFAULT 0
;

ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS actor_id text
;

ALTER TABLE import_rows ADD COLUMN IF NOT EXISTS external_account_id text
;

ALTER TABLE import_rows ADD COLUMN IF NOT EXISTS bound_resources jsonb NOT NULL DEFAULT '{}'::jsonb
;

ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS actor_id text
;
