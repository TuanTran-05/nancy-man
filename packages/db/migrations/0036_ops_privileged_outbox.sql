CREATE TABLE IF NOT EXISTS ops_privileged_operations (
  operation_id UUID PRIMARY KEY,
  run_id TEXT,
  execution_id TEXT,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  actor_ref TEXT,
  actor_session_digest CHAR(64) CHECK (actor_session_digest IS NULL OR actor_session_digest ~ '^[a-f0-9]{64}$'),
  actor_display TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'totp_reset', 'variables_reveal', 'variables_apply', 'database_pii', 'sql_read_preview', 'sql_write'
  )),
  safe_target TEXT,
  subject_digest CHAR(64) CHECK (subject_digest IS NULL OR subject_digest ~ '^[a-f0-9]{64}$'),
  request_id TEXT,
  reason_code TEXT,
  state TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested', 'succeeded', 'failed', 'unknown')),
  result_code TEXT,
  admitted_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  CONSTRAINT ops_privileged_operations_actor_ref_check CHECK (
    (actor_kind = 'platform_staff' AND actor_ref IS NOT NULL AND length(btrim(actor_ref)) > 0)
    OR (actor_kind = 'ops_user' AND actor_ref IS NULL)
    OR (actor_kind = 'ops_user' AND actor_ref IS NOT NULL AND length(btrim(actor_ref)) > 0)
  ),
  CONSTRAINT ops_privileged_operations_state_dates_check CHECK (
    (state = 'requested' AND completed_at IS NULL)
    OR (state <> 'requested' AND completed_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ops_privileged_operations_run_id_uq
  ON ops_privileged_operations (run_id) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ops_privileged_operations_execution_id_uq
  ON ops_privileged_operations (execution_id) WHERE execution_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ops_privileged_operations_reconcile_idx
  ON ops_privileged_operations (admitted_at, operation_id)
  WHERE state = 'requested'
    AND (run_id IS NOT NULL OR execution_id IS NOT NULL OR action = 'totp_reset');

CREATE TABLE IF NOT EXISTS ops_privileged_audit_entries (
  audit_sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id UUID NOT NULL UNIQUE,
  operation_id UUID NOT NULL REFERENCES ops_privileged_operations(operation_id) ON DELETE RESTRICT,
  phase TEXT NOT NULL CHECK (phase IN ('admitted', 'succeeded', 'failed', 'unknown')),
  occurred_at TIMESTAMPTZ NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  actor_ref TEXT,
  actor_session_digest CHAR(64) CHECK (actor_session_digest IS NULL OR actor_session_digest ~ '^[a-f0-9]{64}$'),
  actor_display TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'totp_reset', 'variables_reveal', 'variables_apply', 'database_pii', 'sql_read_preview', 'sql_write'
  )),
  safe_target TEXT NOT NULL CHECK (length(safe_target) BETWEEN 1 AND 160),
  subject_digest CHAR(64) NOT NULL CHECK (subject_digest ~ '^[a-f0-9]{64}$'),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  reason_code TEXT CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  result_code TEXT CHECK (result_code IS NULL OR result_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  payload JSONB NOT NULL,
  previous_hash CHAR(64),
  entry_hash CHAR(64) NOT NULL UNIQUE,
  CONSTRAINT ops_privileged_audit_entries_previous_hash_check CHECK (
    previous_hash IS NULL OR previous_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT ops_privileged_audit_entries_phase_uq UNIQUE (operation_id, phase)
);

CREATE TABLE IF NOT EXISTS ops_privileged_audit_anchor (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  checkpoint_id UUID NOT NULL,
  audit_sequence BIGINT NOT NULL CHECK (audit_sequence > 0),
  boundary_event_id UUID NOT NULL,
  boundary_at TIMESTAMPTZ NOT NULL,
  boundary_hash CHAR(64) NOT NULL CHECK (boundary_hash ~ '^[a-f0-9]{64}$'),
  signer_key_id TEXT NOT NULL CHECK (length(signer_key_id) BETWEEN 1 AND 128),
  signature TEXT NOT NULL CHECK (length(signature) BETWEEN 1 AND 2048),
  stored_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_privileged_outbox (
  event_id UUID PRIMARY KEY REFERENCES ops_privileged_audit_entries(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL REFERENCES ops_privileged_operations(operation_id) ON DELETE RESTRICT,
  phase TEXT NOT NULL CHECK (phase IN ('admitted', 'succeeded', 'failed', 'unknown')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sealed', 'deferred', 'expired')),
  requested_at TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  snapshot_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  CONSTRAINT ops_privileged_outbox_phase_uq UNIQUE (operation_id, phase),
  CONSTRAINT ops_privileged_outbox_snapshot_check CHECK ((state = 'sealed') = (snapshot_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS ops_privileged_outbox_due_idx
  ON ops_privileged_outbox (next_attempt_at, event_id)
  WHERE state IN ('pending', 'deferred');

ALTER TABLE alert_deliveries
  ADD COLUMN IF NOT EXISTS privileged_event_id UUID
    REFERENCES ops_privileged_audit_entries(id) ON DELETE CASCADE;

ALTER TABLE alert_deliveries
  ALTER COLUMN issue_id DROP NOT NULL;

ALTER TABLE alert_deliveries
  DROP CONSTRAINT IF EXISTS alert_deliveries_delivery_kind_check;

ALTER TABLE alert_deliveries
  ADD CONSTRAINT alert_deliveries_delivery_kind_check
  CHECK (delivery_kind IN ('new', 'digest', 'reminder', 'escalation', 'resolved', 'regressed', 'privileged_action'));

ALTER TABLE alert_deliveries
  DROP CONSTRAINT IF EXISTS alert_deliveries_privileged_source_check;

ALTER TABLE alert_deliveries
  ADD CONSTRAINT alert_deliveries_privileged_source_check CHECK (
    (issue_id IS NOT NULL AND alert_rule_id IS NOT NULL AND privileged_event_id IS NULL
      AND delivery_kind <> 'privileged_action')
    OR
    (issue_id IS NULL AND alert_rule_id IS NULL AND privileged_event_id IS NOT NULL
      AND delivery_kind = 'privileged_action' AND notification_channel = 'zalo')
  );

CREATE UNIQUE INDEX IF NOT EXISTS alert_deliveries_privileged_recipient_uq
  ON alert_deliveries (privileged_event_id, notification_channel, principal_ns, principal_id, link_generation)
  WHERE privileged_event_id IS NOT NULL AND principal_ns = 'platform_staff'
    AND principal_id IS NOT NULL AND link_generation IS NOT NULL;

CREATE INDEX IF NOT EXISTS alert_deliveries_privileged_event_idx
  ON alert_deliveries (privileged_event_id)
  WHERE privileged_event_id IS NOT NULL;
