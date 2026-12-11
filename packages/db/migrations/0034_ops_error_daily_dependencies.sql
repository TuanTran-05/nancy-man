-- OM-27a: daily partition creation for the V2 tables. Only a dedicated job role may call it; it can
-- create nothing but UTC-day partitions of the two V2 parents, within validated bounds. Dropping
-- partitions is retention work (OM-27e) and is deliberately not granted here.
CREATE OR REPLACE FUNCTION ensure_ops_daily_partitions(p_first_day date, p_last_day date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  day date;
  parent text;
  created integer := 0;
  lower_bound timestamptz;
  upper_bound timestamptz;
  partition_name text;
BEGIN
  IF p_first_day IS NULL OR p_last_day IS NULL
     OR p_first_day > p_last_day
     OR p_first_day < DATE '2020-01-01'
     OR p_last_day > ((now() AT TIME ZONE 'UTC')::date + 400)
     OR p_last_day - p_first_day > 400 THEN
    RAISE EXCEPTION 'OPS_PARTITION_BOUNDS_INVALID' USING ERRCODE = '22023';
  END IF;
  FOREACH parent IN ARRAY ARRAY['ingest_envelopes_v2', 'error_events_v2'] LOOP
    FOR day IN SELECT generate_series(p_first_day, p_last_day, interval '1 day')::date LOOP
      lower_bound := day::timestamp AT TIME ZONE 'UTC';
      upper_bound := (day + 1)::timestamp AT TIME ZONE 'UTC';
      partition_name := parent || '_' || to_char(day, 'YYYYMMDD');
      IF to_regclass(format('public.%I', partition_name)) IS NULL THEN
        EXECUTE format(
          'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
          partition_name, parent, lower_bound, upper_bound
        );
        created := created + 1;
      END IF;
    END LOOP;
  END LOOP;
  RETURN created;
END;
$$;

REVOKE ALL ON FUNCTION ensure_ops_daily_partitions(date, date) FROM PUBLIC;

-- The DBA creates the job role before this migration (same pattern as the other Ops roles).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_partition_job') THEN
    GRANT EXECUTE ON FUNCTION ensure_ops_daily_partitions(date, date) TO ops_partition_job;
  END IF;
END
$$;

-- Today and the next 7 UTC days.
SELECT ensure_ops_daily_partitions(
  (now() AT TIME ZONE 'UTC')::date,
  (now() AT TIME ZONE 'UTC')::date + 7
);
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
-- OM-25B: relation between an indexed log and an issue (promotion provenance). Additive only; written
-- by the processor only while OPS_LOG_PROMOTE_ISSUES=true. One row per log (log_id is the writer's
-- source+cursor+generation hash, so a replay is a no-op). The row copies the log's identifying
-- metadata (source, unit, severity, time) and never its message, so it can outlive the 30-day log
-- index as a tombstone; the purge policy belongs to OM-27e. No foreign key to log_events (it is
-- partitioned by first_indexed_at, which a relation row does not carry).
CREATE TABLE IF NOT EXISTS log_issue_links (
  log_id char(64) PRIMARY KEY CHECK (log_id ~ '^[0-9a-f]{64}$'),
  relation text NOT NULL CHECK (relation IN ('merged', 'promoted')),
  issue_id uuid NOT NULL REFERENCES error_issues(id) ON DELETE RESTRICT,
  event_id text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 128),
  source_id text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 128),
  unit text NOT NULL CHECK (char_length(unit) BETWEEN 1 AND 256),
  severity text NOT NULL CHECK (severity IN ('debug', 'info', 'notice', 'warning', 'error', 'critical')),
  occurred_at timestamptz NOT NULL,
  policy_version text NOT NULL CHECK (char_length(policy_version) BETWEEN 1 AND 16),
  linked_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS log_issue_links_issue_idx ON log_issue_links (issue_id, occurred_at DESC, log_id DESC);
CREATE INDEX IF NOT EXISTS log_issue_links_occurred_idx ON log_issue_links (occurred_at);
