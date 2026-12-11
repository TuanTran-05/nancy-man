ALTER TABLE alert_deliveries
  ADD COLUMN IF NOT EXISTS transition_id text,
  ADD COLUMN IF NOT EXISTS principal_ns text,
  ADD COLUMN IF NOT EXISTS principal_id text,
  ADD COLUMN IF NOT EXISTS link_generation integer,
  ADD COLUMN IF NOT EXISTS route_key text,
  ADD COLUMN IF NOT EXISTS dispatch_state text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS attempt_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatch_lease_generation bigint,
  ADD COLUMN IF NOT EXISTS dispatch_lease_token uuid;

ALTER TABLE alert_deliveries
  DROP CONSTRAINT IF EXISTS alert_deliveries_dispatch_state_check;

ALTER TABLE alert_deliveries
  ADD CONSTRAINT alert_deliveries_dispatch_state_check
  CHECK (dispatch_state IN ('pending', 'claimed', 'authorizing', 'in_flight', 'sent', 'retryable', 'ambiguous', 'quarantined', 'superseded'));

ALTER TABLE alert_deliveries
  DROP CONSTRAINT IF EXISTS alert_deliveries_principal_identity_check;

ALTER TABLE alert_deliveries
  ADD CONSTRAINT alert_deliveries_principal_identity_check CHECK (
    (principal_ns IS NULL AND principal_id IS NULL AND link_generation IS NULL)
    OR (principal_ns = 'platform_staff' AND principal_id IS NOT NULL AND length(btrim(principal_id)) > 0
        AND link_generation IS NOT NULL AND link_generation > 0)
  );

DROP INDEX IF EXISTS alert_deliveries_transition_recipient_uq;

CREATE UNIQUE INDEX IF NOT EXISTS alert_deliveries_transition_principal_uq
  ON alert_deliveries (transition_id, notification_channel, principal_ns, principal_id, link_generation)
  WHERE transition_id IS NOT NULL AND principal_ns IS NOT NULL AND principal_id IS NOT NULL
    AND link_generation IS NOT NULL;

CREATE INDEX IF NOT EXISTS alert_deliveries_dispatch_due_idx
  ON alert_deliveries (requested_at, id)
  WHERE dispatch_state IN ('pending', 'retryable') AND delivered_at IS NULL AND failed_at IS NULL;

CREATE TABLE IF NOT EXISTS alert_sender_lease (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  owner text NOT NULL,
  generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
  lease_token uuid,
  lease_until timestamptz,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS alert_sender_watermark (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  started_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_dispatch_transitions (
  id uuid PRIMARY KEY,
  transition_id text NOT NULL,
  issue_id uuid NOT NULL REFERENCES error_issues(id),
  alert_rule_id uuid NOT NULL REFERENCES alert_rules(id),
  delivery_kind text NOT NULL CHECK (delivery_kind IN ('new', 'digest', 'reminder', 'escalation', 'resolved', 'regressed')),
  notification_channel text NOT NULL CHECK (notification_channel = 'zalo'),
  dispatch_state text NOT NULL DEFAULT 'pending'
    CHECK (dispatch_state IN ('pending', 'claimed', 'deferred', 'sealed', 'quarantined')),
  requested_at timestamptz NOT NULL,
  metadata jsonb NOT NULL,
  dedup_key text NOT NULL UNIQUE,
  snapshot_at timestamptz,
  failed_at timestamptz,
  failure_code text,
  reconcile_attempt_count integer NOT NULL DEFAULT 0 CHECK (reconcile_attempt_count >= 0),
  dispatch_lease_generation bigint,
  dispatch_lease_token uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((dispatch_state = 'sealed') = (snapshot_at IS NOT NULL)),
  CHECK (NOT (metadata ?| ARRAY['recipientReference', 'recipientCiphertext']))
);

CREATE INDEX IF NOT EXISTS alert_dispatch_transitions_due_idx
  ON alert_dispatch_transitions (requested_at, id)
  WHERE dispatch_state IN ('pending', 'deferred');

CREATE INDEX IF NOT EXISTS alert_dispatch_transitions_transition_idx
  ON alert_dispatch_transitions (transition_id);

INSERT INTO alert_sender_watermark (singleton, started_at)
VALUES (true, now())
ON CONFLICT (singleton) DO NOTHING;

-- Old rows have no transition/recipient attribution. Keep them for reconciliation, never retry them.
UPDATE alert_deliveries
SET dispatch_state = 'quarantined',
    failure_code = COALESCE(failure_code, 'PRE_CUTOVER_UNVERIFIED')
WHERE delivered_at IS NULL
  AND failed_at IS NULL
  AND (principal_ns IS DISTINCT FROM 'platform_staff' OR principal_id IS NULL OR link_generation IS NULL);

-- Destination values from the legacy sender are never retained in the new outbox.
UPDATE alert_deliveries
SET metadata = COALESCE(metadata, '{}'::jsonb) - 'recipientReference' - 'recipientCiphertext';

ALTER TABLE alert_deliveries
  DROP CONSTRAINT IF EXISTS alert_deliveries_no_recipient_material_check;

ALTER TABLE alert_deliveries
  ADD CONSTRAINT alert_deliveries_no_recipient_material_check
  CHECK (NOT (metadata ?| ARRAY['recipientReference', 'recipientCiphertext']));
