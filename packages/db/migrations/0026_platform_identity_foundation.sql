-- OM-13: Platform (vps) identity foundation. Additive only.
CREATE TABLE IF NOT EXISTS ops_assertion_nonces (
  nonce text PRIMARY KEY CHECK (nonce ~ '^[A-Za-z0-9_-]{16,255}$'),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ops_assertion_nonces_expires_idx ON ops_assertion_nonces (expires_at);

CREATE TABLE IF NOT EXISTS ops_feature_flags (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{1,63}$'),
  enabled boolean NOT NULL DEFAULT false,
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by text
);

INSERT INTO ops_feature_flags (key)
VALUES
  ('console_read'),
  ('workflow_write'),
  ('log_ingest'),
  ('log_reader'),
  ('log_export'),
  ('release_metadata'),
  ('retention_purge'),
  ('alert_sender_pg'),
  ('alert_sender_sqlite_v2'),
  ('totp'),
  ('reveal_pii'),
  ('reveal_variables'),
  ('config_apply'),
  ('sql_read_preview'),
  ('sql_write')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS platform_staff_identities (
  auth_uid text PRIMARY KEY CHECK (char_length(auth_uid) BETWEEN 1 AND 255),
  display_name text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

-- OM-16: keyset paging for the issue inbox, ORDER BY last_seen_at DESC, id DESC.
CREATE INDEX IF NOT EXISTS error_issues_last_seen_id_idx
  ON error_issues (last_seen_at DESC, id DESC);
