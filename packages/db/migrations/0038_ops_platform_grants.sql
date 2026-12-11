CREATE TABLE IF NOT EXISTS ops_platform_grants (
  grant_id UUID PRIMARY KEY,
  auth_uid TEXT NOT NULL CHECK (length(auth_uid) BETWEEN 1 AND 256),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 256),
  factor_id UUID NOT NULL,
  factor_generation INTEGER NOT NULL CHECK (factor_generation > 0),
  capability TEXT NOT NULL CHECK (capability IN (
    'variables_reveal', 'variables_apply', 'database_pii', 'sql_read_preview', 'sql_write'
  )),
  target_key TEXT NOT NULL CHECK (length(target_key) BETWEEN 1 AND 256),
  subject_digest CHAR(64) NOT NULL CHECK (subject_digest ~ '^[0-9a-f]{64}$'),
  reusable BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT ops_platform_grants_factor_generation_fk
    FOREIGN KEY (factor_id, factor_generation)
    REFERENCES ops_platform_totp_factors (factor_id, generation)
);

CREATE INDEX IF NOT EXISTS ops_platform_grants_current_by_uid
  ON ops_platform_grants (auth_uid, session_id, expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ops_platform_grants_factor_generation
  ON ops_platform_grants (factor_id, factor_generation);

-- Only keyed digests are stored here; raw IP addresses and identifiers are never persisted.
CREATE TABLE IF NOT EXISTS ops_totp_rate_limits (
  bucket_digest CHAR(64) PRIMARY KEY CHECK (bucket_digest ~ '^[0-9a-f]{64}$'),
  bucket_kind TEXT NOT NULL CHECK (bucket_kind IN ('factor', 'session', 'ip')),
  window_started_at TIMESTAMPTZ NOT NULL,
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  blocked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
