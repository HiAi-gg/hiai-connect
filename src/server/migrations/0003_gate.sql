CREATE TABLE IF NOT EXISTS gate_policies (
  project text NOT NULL,
  version integer NOT NULL,
  rules text NOT NULL,
  created_by text NOT NULL,
  note text,
  created_at text NOT NULL,
  PRIMARY KEY (project, version)
);

CREATE TABLE IF NOT EXISTS gate_decisions (
  id text PRIMARY KEY,
  project text NOT NULL,
  environment text NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  connection_id text,
  subject text,
  fingerprint text NOT NULL,
  effect text NOT NULL,
  code text NOT NULL,
  explanation text NOT NULL,
  rule_ids text NOT NULL,
  policy_versions text NOT NULL,
  mode text NOT NULL,
  observed text,
  created_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS gate_decisions_project_idx ON gate_decisions (project, created_at);

CREATE TABLE IF NOT EXISTS gate_approvals (
  id text PRIMARY KEY,
  project text NOT NULL,
  environment text NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  subject text NOT NULL,
  batch text,
  fingerprint text NOT NULL,
  basis text NOT NULL,
  recipients text,
  request text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL,
  requested_at text NOT NULL,
  expires_at text NOT NULL,
  decided_by text,
  decided_at text,
  decision_note text,
  execution_id text
);

CREATE INDEX IF NOT EXISTS gate_approvals_subject_idx ON gate_approvals (project, environment, action, subject);

CREATE INDEX IF NOT EXISTS gate_approvals_status_idx ON gate_approvals (project, status);

CREATE TABLE IF NOT EXISTS gate_executions (
  id text PRIMARY KEY,
  project text NOT NULL,
  idempotency_key text NOT NULL,
  environment text NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  connection_id text,
  subject text,
  batch text,
  fingerprint text NOT NULL,
  request text NOT NULL,
  decision_id text NOT NULL,
  approval_id text,
  state text NOT NULL,
  attempts integer NOT NULL,
  receipt text,
  error_code text,
  started_at text NOT NULL,
  finished_at text,
  UNIQUE (project, idempotency_key)
);

CREATE TABLE IF NOT EXISTS gate_reservations (
  execution_id text NOT NULL,
  limit_key text NOT NULL,
  period text NOT NULL,
  amount double precision NOT NULL,
  state text NOT NULL,
  PRIMARY KEY (execution_id, limit_key)
);

CREATE INDEX IF NOT EXISTS gate_reservations_limit_idx ON gate_reservations (limit_key, period);

CREATE TABLE IF NOT EXISTS gate_suppressions (
  project text NOT NULL,
  recipient text NOT NULL,
  reason text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (project, recipient)
);

CREATE TABLE IF NOT EXISTS gate_pauses (
  project text NOT NULL,
  action text NOT NULL,
  reason text NOT NULL,
  created_by text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (project, action)
);

CREATE TABLE IF NOT EXISTS gate_events (
  id text PRIMARY KEY,
  project text NOT NULL,
  actor text NOT NULL,
  kind text NOT NULL,
  target text,
  detail text NOT NULL,
  created_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS gate_events_project_idx ON gate_events (project, created_at);

CREATE TABLE gate_routes (
  project_id text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  connection_id text NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
  operation text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, connection_id, operation)
);

CREATE INDEX audit_events_created_idx ON audit_events (created_at);
