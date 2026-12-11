-- OM-21: quota reservations taken by the receiver (OM-21b) before it stores a segment. A lock key
-- (source) has at most one open reservation per generation; an abandoned one expires and is reaped.
CREATE TABLE IF NOT EXISTS log_quota_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lock_key text NOT NULL CHECK (char_length(lock_key) BETWEEN 1 AND 255),
  generation bigint NOT NULL CHECK (generation >= 0),
  estimate_bytes bigint NOT NULL CHECK (estimate_bytes > 0),
  owner text NOT NULL CHECK (char_length(owner) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  released_at timestamptz,
  release_reason text CHECK (release_reason IS NULL OR release_reason IN ('committed', 'aborted', 'expired')),
  CONSTRAINT log_quota_reservations_release_pair CHECK ((released_at IS NULL) = (release_reason IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS log_quota_reservations_open_key_idx
  ON log_quota_reservations (lock_key, generation)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS log_quota_reservations_open_expiry_idx
  ON log_quota_reservations (expires_at)
  WHERE released_at IS NULL;
