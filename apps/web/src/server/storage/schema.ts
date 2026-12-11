export const SCHEMA_VERSION = 4;

export const schemaSql = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  totp_secret_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  csrf_token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  attempted_at TEXT NOT NULL,
  success INTEGER NOT NULL CHECK (success IN (0, 1))
);

CREATE TABLE IF NOT EXISTS monitor_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor TEXT NOT NULL,
  level TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  latency_ms INTEGER,
  details_json TEXT NOT NULL,
  error_code TEXT
);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  monitor TEXT NOT NULL,
  level TEXT NOT NULL,
  state TEXT NOT NULL,
  occurrence_count INTEGER NOT NULL,
  opened_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  recovered_at TEXT,
  acknowledged_at TEXT,
  acknowledged_by TEXT,
  note TEXT,
  safe_summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  id TEXT PRIMARY KEY,
  incident_id TEXT REFERENCES incidents(id) ON DELETE SET NULL,
  recipient_ciphertext TEXT NOT NULL,
  recipient_hash TEXT,
  recipient_principal_id TEXT,
  recipient_principal_ns TEXT,
  recipient_generation INTEGER,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt_count INTEGER NOT NULL,
  next_attempt_at TEXT NOT NULL,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  attempt_started_at TEXT,
  provider_message_id TEXT,
  sender_generation INTEGER,
  sender_lease_token TEXT
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  details_json TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collector_cursors (
  source TEXT PRIMARY KEY,
  inode INTEGER NOT NULL,
  offset INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_rollups (
  day TEXT NOT NULL,
  monitor TEXT NOT NULL,
  sample_count INTEGER NOT NULL,
  last_observed_at TEXT NOT NULL,
  last_level TEXT NOT NULL,
  PRIMARY KEY (day, monitor)
);

CREATE TABLE IF NOT EXISTS retention_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  raw_cutoff TEXT,
  rollup_cutoff TEXT,
  event_cutoff TEXT,
  last_completed_at TEXT
);

INSERT OR IGNORE INTO retention_state (singleton) VALUES (1);

CREATE TABLE IF NOT EXISTS retention_rollup_stage (
  day TEXT NOT NULL,
  monitor TEXT NOT NULL,
  sample_count INTEGER NOT NULL,
  last_observed_at TEXT NOT NULL,
  last_level TEXT NOT NULL,
  PRIMARY KEY (day, monitor)
);

CREATE TABLE IF NOT EXISTS zalo_link_codes (
  code_hash TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE TABLE IF NOT EXISTS zalo_links (
  principal_id TEXT PRIMARY KEY,
  chat_id_hash TEXT NOT NULL UNIQUE,
  chat_id_ciphertext TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  disabled_at TEXT,
  link_generation INTEGER NOT NULL DEFAULT 1,
  principal_ns TEXT NOT NULL DEFAULT 'ops_user'
);

-- OM-17: approved legacy (man ops_user) -> Platform staff identity pairing for in-place Zalo link transfer.
CREATE TABLE IF NOT EXISTS principal_mapping (
  legacy_principal_id TEXT PRIMARY KEY,
  platform_auth_uid TEXT NOT NULL UNIQUE,
  approved_by TEXT,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS zalo_webhook_events (
  event_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- OM-18: schema only (used by OM-28 sender / OM-54 cutover). Not read or written by the v1 paths.
CREATE TABLE IF NOT EXISTS alert_deliveries_v2 (
  id TEXT PRIMARY KEY,
  incident_id TEXT REFERENCES incidents(id) ON DELETE SET NULL,
  recipient_principal_ns TEXT NOT NULL DEFAULT 'ops_user',
  recipient_principal_id TEXT,
  recipient_hash TEXT,
  link_generation INTEGER,
  recipient_ciphertext TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  attempt_started_at TEXT,
  provider_message_id TEXT,
  sender_generation INTEGER,
  sender_lease_token TEXT
);

CREATE TABLE IF NOT EXISTS sender_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  owner TEXT NOT NULL CHECK (owner IN ('ops_web', 'ops_api')),
  changed_at TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  lease_until TEXT,
  lease_token TEXT,
  sender_mode TEXT NOT NULL DEFAULT 'legacy' CHECK (sender_mode IN ('legacy', 'v2'))
);

CREATE TABLE IF NOT EXISTS internal_protocol_calls (
  day TEXT NOT NULL,
  route TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version IN (1, 2)),
  count INTEGER NOT NULL,
  PRIMARY KEY (day, route, version)
);

CREATE INDEX IF NOT EXISTS idx_samples_monitor_observed ON monitor_samples (monitor, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_state_seen ON incidents (state, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON alert_deliveries (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_v2_due ON alert_deliveries_v2 (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_audit_occurred ON audit_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_attempts_username_time ON login_attempts (username, attempted_at DESC);
CREATE INDEX IF NOT EXISTS idx_zalo_links_active ON zalo_links (disabled_at, linked_at DESC);
`;
