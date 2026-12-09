-- OM-27b: durable checkpoints for the resumable legacy <-> daily backfill. One row per
-- (direction, stream, window); the backfill updates it in the same transaction as the copied batch,
-- so a crash or abort resumes after the last committed batch and never re-copies it. Nothing here
-- enables output, switches schema or purges (OM-27d/OM-27e own those).
CREATE TABLE IF NOT EXISTS ops_error_backfill_checkpoint (
  direction text NOT NULL CHECK (direction IN ('legacy-to-daily', 'daily-to-legacy')),
  stream text NOT NULL CHECK (stream IN ('envelopes', 'events')),
  window_from timestamptz NOT NULL,
  window_to timestamptz NOT NULL,
  cursor_ts timestamptz,
  cursor_id uuid,
  copied bigint NOT NULL DEFAULT 0 CHECK (copied >= 0),
  skipped bigint NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  completed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (direction, stream, window_from, window_to),
  CHECK (window_from < window_to),
  CHECK ((cursor_ts IS NULL) = (cursor_id IS NULL))
);
