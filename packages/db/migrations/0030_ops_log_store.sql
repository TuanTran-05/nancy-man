-- OM-21: bounded log store for the P2 pipeline. Additive only; the log_ingest flag stays OFF until
-- the writer (OM-22) and receiver (OM-21b) ship. pg_trgm is a trusted extension, so the database
-- owner creates it; application roles receive DML only and never extension or DDL rights.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Indexed copy of filtered log records, partitioned by UTC day of first_indexed_at (immutable).
-- id = sha256 over source + cursor + generation (computed by the writer), so a replayed segment
-- hits the primary key instead of duplicating rows inside a partition.
CREATE TABLE IF NOT EXISTS log_events (
  id char(64) NOT NULL CHECK (id ~ '^[0-9a-f]{64}$'),
  first_indexed_at timestamptz NOT NULL DEFAULT now(),
  occurred_at timestamptz NOT NULL,
  source_id text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 128),
  unit text NOT NULL CHECK (char_length(unit) BETWEEN 1 AND 256),
  severity text NOT NULL CHECK (severity IN ('debug', 'info', 'notice', 'warning', 'error', 'critical')),
  message text NOT NULL CHECK (char_length(message) <= 8192),
  request_id text CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 128),
  release text CHECK (release IS NULL OR char_length(release) BETWEEN 1 AND 128),
  self boolean NOT NULL DEFAULT false,
  PRIMARY KEY (first_indexed_at, id)
) PARTITION BY RANGE (first_indexed_at);

CREATE INDEX IF NOT EXISTS log_events_indexed_idx ON log_events (first_indexed_at DESC, id);
CREATE INDEX IF NOT EXISTS log_events_severity_idx ON log_events (severity, first_indexed_at DESC);
CREATE INDEX IF NOT EXISTS log_events_source_idx ON log_events (source_id, occurred_at DESC, id);
CREATE INDEX IF NOT EXISTS log_events_request_idx ON log_events (request_id, occurred_at DESC)
  WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS log_events_message_trgm_idx ON log_events USING gin (message gin_trgm_ops);

-- The partition key and the id never change after insert (an UPDATE would move the row between
-- partitions and break retention by day).
CREATE OR REPLACE FUNCTION log_events_keys_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.first_indexed_at IS DISTINCT FROM OLD.first_indexed_at OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'log_events.first_indexed_at and id are immutable'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER log_events_keys_immutable_trigger
  BEFORE UPDATE ON log_events
  FOR EACH ROW EXECUTE FUNCTION log_events_keys_immutable();

-- Daily UTC partitions, today-2 .. today+7 (same shape as the realtime dedup partitions). Rows
-- outside the window are rejected, never routed to a default partition. Re-runnable.
CREATE OR REPLACE FUNCTION ensure_log_event_partitions(
  reference_date date DEFAULT (now() AT TIME ZONE 'UTC')::date
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  day_offset integer;
  partition_date date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ops:log_events:partition-ensure', 0));

  FOR day_offset IN -2..7 LOOP
    partition_date := reference_date + day_offset;
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF log_events FOR VALUES FROM (%L) TO (%L)',
      'log_events_' || to_char(partition_date, 'YYYYMMDD'),
      to_char(partition_date, 'YYYY-MM-DD') || ' 00:00:00+00',
      to_char(partition_date + 1, 'YYYY-MM-DD') || ' 00:00:00+00'
    );
  END LOOP;
END;
$$;

SELECT ensure_log_event_partitions();

-- Records that were NOT stored. Own bounded table: one row per (source, gap start) so repeated
-- reports coalesce, every cursor is size-capped, and count NULL means "not yet known".
CREATE TABLE IF NOT EXISTS log_gaps (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 128),
  from_cursor jsonb NOT NULL CHECK (
    jsonb_typeof(from_cursor) = 'object'
    AND from_cursor->>'kind' IN ('journal', 'file')
    AND octet_length(from_cursor::text) <= 1024
  ),
  to_cursor jsonb CHECK (
    to_cursor IS NULL OR (
      jsonb_typeof(to_cursor) = 'object'
      AND to_cursor->>'kind' IN ('journal', 'file')
      AND octet_length(to_cursor::text) <= 1024
    )
  ),
  observed_at timestamptz NOT NULL,
  count bigint CHECK (count IS NULL OR count >= 0),
  reason text NOT NULL CHECK (reason IN ('quota', 'spool-full', 'source-rotated', 'journal-vacuum')),
  UNIQUE (source_id, from_cursor)
);

CREATE INDEX IF NOT EXISTS log_gaps_observed_idx ON log_gaps (observed_at);

-- Last ACKed segment and durable cursor per source (one row each).
CREATE TABLE IF NOT EXISTS logagent_cursors (
  source_id text PRIMARY KEY CHECK (char_length(source_id) BETWEEN 1 AND 128),
  committed_through jsonb NOT NULL CHECK (
    jsonb_typeof(committed_through) = 'object' AND octet_length(committed_through::text) <= 1024
  ),
  last_segment_id char(64) NOT NULL CHECK (last_segment_id ~ '^[0-9a-f]{64}$'),
  last_disposition text NOT NULL CHECK (last_disposition IN ('stored', 'dropped-recorded')),
  last_stored_count integer NOT NULL CHECK (last_stored_count >= 0),
  last_gap_count bigint CHECK (last_gap_count IS NULL OR last_gap_count >= 0),
  acked_at timestamptz NOT NULL DEFAULT now()
);
