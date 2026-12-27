CREATE TABLE IF NOT EXISTS projects (
  id text PRIMARY KEY,
  source_service text NOT NULL,
  source_tenant text NOT NULL,
  source_project_id text NOT NULL,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT projects_source_unique UNIQUE (source_service, source_tenant, source_project_id)
);

CREATE TABLE IF NOT EXISTS service_grants (
  id text PRIMARY KEY,
  service_id text NOT NULL,
  project_id text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT service_grants_unique UNIQUE (service_id, project_id)
);

CREATE TABLE IF NOT EXISTS connections (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  provider text NOT NULL,
  auth_kind text NOT NULL,
  status text NOT NULL,
  display_name text,
  external_account_id text,
  scopes text[] NOT NULL DEFAULT '{}',
  capabilities text[] NOT NULL DEFAULT '{}',
  health text NOT NULL DEFAULT 'unknown',
  token_expires_at timestamptz,
  key_version integer,
  legacy_external_id text,
  legacy_postiz_id text,
  source_account_id text,
  source_service text,
  source_tenant text,
  callback_path text,
  bound_resources jsonb NOT NULL DEFAULT '{}'::jsonb,
  ciphertext text,
  iv text,
  wrapped_dek text,
  wrap_iv text,
  dek_algorithm text,
  credential_purpose text,
  refresh_generation integer NOT NULL DEFAULT 0,
  verified_scopes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS connections_project_idx ON connections (project_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  id text PRIMARY KEY,
  state_hash text NOT NULL UNIQUE,
  project_id text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  connection_id text REFERENCES connections (id) ON DELETE CASCADE,
  actor_service text NOT NULL,
  provider text NOT NULL,
  return_url text NOT NULL,
  redirect_uri text NOT NULL,
  pkce_ciphertext text,
  pkce_iv text,
  pkce_wrapped_dek text,
  pkce_wrap_iv text,
  pkce_key_version integer,
  connection_generation integer NOT NULL DEFAULT 0,
  actor_id text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS import_rows (
  id text PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  source_service text NOT NULL,
  source_tenant text NOT NULL,
  source_account_id text NOT NULL,
  provider text NOT NULL,
  project_id text,
  connection_id text,
  status text NOT NULL,
  unresolved_reason text,
  legacy_external_id text,
  legacy_postiz_id text,
  external_account_id text,
  bound_resources jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id text PRIMARY KEY,
  actor_service text,
  actor_id text,
  project_id text,
  connection_id text,
  action text NOT NULL,
  classification text,
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
