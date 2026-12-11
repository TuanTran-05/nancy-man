ALTER TABLE alert_deliveries
  ADD COLUMN IF NOT EXISTS transition_id text,
  ADD COLUMN IF NOT EXISTS recipient_ref text,
  ADD COLUMN IF NOT EXISTS recipient_generation integer,
  ADD COLUMN IF NOT EXISTS route_key text,
  ADD COLUMN IF NOT EXISTS dispatch_state text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS attempt_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatch_lease_generation bigint,
  ADD COLUMN IF NOT EXISTS dispatch_lease_token uuid;

ALTER TABLE alert_deliveries
  DROP CONSTRAINT IF EXISTS alert_deliveries_dispatch_state_check;

ALTER TABLE alert_deliveries
  ADD CONSTRAINT alert_deliveries_dispatch_state_check
  CHECK (dispatch_state IN ('pending', 'claimed', 'in_flight', 'sent', 'retryable', 'ambiguous', 'quarantined'));

CREATE UNIQUE INDEX IF NOT EXISTS alert_deliveries_transition_recipient_uq
  ON alert_deliveries (transition_id, alert_rule_id, recipient_ref)
  WHERE transition_id IS NOT NULL AND alert_rule_id IS NOT NULL AND recipient_ref IS NOT NULL;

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

INSERT INTO alert_sender_watermark (singleton, started_at)
VALUES (true, now())
ON CONFLICT (singleton) DO NOTHING;

-- Old rows have no transition/recipient attribution. Keep them for reconciliation, never retry them.
UPDATE alert_deliveries
SET dispatch_state = 'quarantined',
    failure_code = COALESCE(failure_code, 'PRE_CUTOVER_UNVERIFIED')
WHERE delivered_at IS NULL
  AND failed_at IS NULL
  AND recipient_ref IS NULL;
