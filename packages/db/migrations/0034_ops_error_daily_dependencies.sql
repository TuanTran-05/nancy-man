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
-- OM-27e: retention has an independent, fixed 30-day indexed-time policy. The flag is dark by
-- default. The dedicated retention role can call this bounded SECURITY DEFINER function, but it
-- receives no direct table DDL or DELETE grants from this migration.
ALTER TABLE error_issues
  ADD COLUMN IF NOT EXISTS tombstoned_at timestamptz;

ALTER TABLE alert_deliveries
  ADD COLUMN IF NOT EXISTS tombstoned_at timestamptz;

CREATE OR REPLACE FUNCTION run_daily_error_retention(
  p_now timestamptz,
  p_cutoff timestamptz,
  p_apply boolean
)
RETURNS TABLE (
  partitions text[],
  blocking_claims bigint,
  closed_issues_tombstoned bigint,
  provenance_minute_candidates bigint,
  provenance_minute_deleted bigint,
  request_minute_candidates bigint,
  request_minute_deleted bigint,
  dry_run boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  generation_row record;
  child record;
  bounds text[];
  lower_bound timestamptz;
  upper_bound timestamptz;
  recent_received bigint;
  parent_name text;
  child_name text;
  changed bigint;
  optional_table text;
  has_legacy_envelope_partition boolean := false;
  has_v2_envelope_partition boolean := false;
BEGIN
  partitions := ARRAY[]::text[];
  blocking_claims := 0;
  closed_issues_tombstoned := 0;
  provenance_minute_candidates := 0;
  provenance_minute_deleted := 0;
  request_minute_candidates := 0;
  request_minute_deleted := 0;
  dry_run := true;

  IF p_now IS NULL OR p_cutoff IS NULL OR p_apply IS NULL
     OR p_cutoff <> p_now - INTERVAL '30 days' THEN
    RAISE EXCEPTION 'OPS_RETENTION_INVALID_WINDOW' USING ERRCODE = '22023';
  END IF;

  -- Do not wait behind a cutover or active writer. Hold the exclusive admission fence while
  -- temporarily retiring envelope foreign keys and dropping their partitions.
  IF NOT pg_try_advisory_xact_lock(ops_admission_lock_key()) THEN
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('edutrack-ops-daily-retention-v1', 0)) THEN
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT admission, schema_version, epoch
    INTO generation_row
    FROM ops_schema_generation
   WHERE singleton = true;
  IF generation_row.admission IS DISTINCT FROM 'open' THEN
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT count(*)::bigint
    INTO blocking_claims
    FROM (
      SELECT 1
        FROM ingest_processing
       WHERE envelope_received_at < p_cutoff
         AND state IN ('pending', 'claimed', 'retrying')
      UNION ALL
      SELECT 1
        FROM ingest_processing_v2
       WHERE envelope_first_indexed_at < p_cutoff
         AND state IN ('pending', 'claimed', 'retrying')
    ) claims;

  IF NOT EXISTS (
    SELECT 1 FROM ops_feature_flags WHERE key = 'retention_purge' AND enabled = true
  ) THEN
    p_apply := false;
  END IF;

  FOR child IN
    SELECT parent.relname AS parent_name,
           child_class.relname AS child_name,
           child_class.oid AS child_oid,
           pg_get_expr(child_class.relpartbound, child_class.oid) AS bound_expr
      FROM pg_inherits AS inheritance
      JOIN pg_class AS parent ON parent.oid = inheritance.inhparent
      JOIN pg_namespace AS parent_namespace ON parent_namespace.oid = parent.relnamespace
      JOIN pg_class AS child_class ON child_class.oid = inheritance.inhrelid
     WHERE parent_namespace.nspname = 'public'
       AND parent.relname IN (
         'error_events', 'ingest_envelopes', 'error_events_v2', 'ingest_envelopes_v2'
       )
     ORDER BY parent.relname, child_class.relname
  LOOP
    parent_name := child.parent_name;
    child_name := child.child_name;
    bounds := regexp_match(child.bound_expr, 'FROM \(''([^'']+)''\) TO \(''([^'']+)''\)');
    IF bounds IS NULL OR array_length(bounds, 1) <> 2 THEN
      CONTINUE;
    END IF;
    BEGIN
      lower_bound := bounds[1]::timestamptz;
      upper_bound := bounds[2]::timestamptz;
    EXCEPTION WHEN others THEN
      CONTINUE;
    END;
    IF lower_bound >= upper_bound OR upper_bound > p_cutoff
       OR (lower_bound AT TIME ZONE 'UTC') <> date_trunc('day', lower_bound AT TIME ZONE 'UTC') THEN
      CONTINUE;
    END IF;

    IF parent_name IN ('error_events_v2', 'ingest_envelopes_v2') THEN
      IF child_name !~ ('^' || parent_name || '_[0-9]{8}$')
         OR to_char(lower_bound AT TIME ZONE 'UTC', 'YYYYMMDD') <> right(child_name, 8)
         OR upper_bound <> lower_bound + INTERVAL '1 day' THEN
        CONTINUE;
      END IF;
    ELSE
      IF child_name !~ ('^' || parent_name || '_[0-9]{6}$')
         OR extract(day FROM lower_bound AT TIME ZONE 'UTC') <> 1
         OR to_char(lower_bound AT TIME ZONE 'UTC', 'YYYYMM') <> right(child_name, 6)
         OR upper_bound <> lower_bound + INTERVAL '1 month' THEN
        CONTINUE;
      END IF;
    END IF;

    -- Legacy events are partitioned by occurred_at, so a late-arriving event can still belong to
    -- an old partition. Keep that whole partition if any row was first received inside the window.
    IF parent_name = 'error_events' THEN
      EXECUTE format('SELECT count(*) FROM public.%I WHERE received_at >= $1', child_name)
        INTO recent_received USING p_cutoff;
      IF recent_received > 0 THEN
        CONTINUE;
      END IF;
    END IF;

    partitions := array_append(partitions, child_name);
  END LOOP;

  -- Count both optional tables independently on every admitted dry-run and apply attempt.
  -- Counts are exact; DELETE work below is independently capped to one bounded batch per table.
  FOREACH optional_table IN ARRAY ARRAY['ingest_provenance_minute', 'ingest_request_minute'] LOOP
    IF to_regclass(format('public.%I', optional_table)) IS NOT NULL THEN
      EXECUTE format('SELECT count(*)::bigint FROM public.%I WHERE bucket < $1', optional_table)
        INTO changed USING p_cutoff;
      IF optional_table = 'ingest_provenance_minute' THEN
        provenance_minute_candidates := changed;
      ELSE
        request_minute_candidates := changed;
      END IF;
    END IF;
  END LOOP;

  IF NOT p_apply OR blocking_claims > 0 THEN
    RETURN NEXT;
    RETURN;
  END IF;

  dry_run := false;

  -- Retire terminal processing rows only in envelope partitions that are about to be removed.
  FOREACH child_name IN ARRAY partitions LOOP
    SELECT parent.relname INTO parent_name
      FROM pg_inherits AS inheritance
      JOIN pg_class AS parent ON parent.oid = inheritance.inhparent
      JOIN pg_class AS child_class ON child_class.oid = inheritance.inhrelid
     WHERE child_class.relname = child_name
       AND parent.relname IN ('ingest_envelopes', 'ingest_envelopes_v2');
    IF parent_name = 'ingest_envelopes' THEN
      has_legacy_envelope_partition := true;
      EXECUTE format(
        'DELETE FROM ingest_processing AS processing USING public.%I AS envelope
          WHERE processing.envelope_id = envelope.id
            AND processing.envelope_received_at = envelope.received_at
            AND processing.state IN (''processed'', ''dead_lettered'')',
        child_name
      );
    ELSIF parent_name = 'ingest_envelopes_v2' THEN
      has_v2_envelope_partition := true;
      EXECUTE format(
        'DELETE FROM ingest_processing_v2 AS processing USING public.%I AS envelope
          WHERE processing.envelope_id = envelope.id
            AND processing.envelope_first_indexed_at = envelope.first_indexed_at
            AND processing.state IN (''processed'', ''dead_lettered'')',
        child_name
      );
    END IF;
    parent_name := NULL;
  END LOOP;

  -- PostgreSQL installs per-partition FK dependencies for the processing tables. Retiring the
  -- terminal rows above is necessary but not sufficient to drop the referenced envelope child.
  -- The exclusive admission lock keeps writers out while these parent constraints are replaced.
  IF has_legacy_envelope_partition THEN
    ALTER TABLE ingest_processing
      DROP CONSTRAINT IF EXISTS ingest_processing_envelope_id_envelope_received_at_fkey;
  END IF;
  IF has_v2_envelope_partition THEN
    ALTER TABLE ingest_processing_v2
      DROP CONSTRAINT IF EXISTS ingest_processing_v2_envelope_id_envelope_first_indexed_at_fkey;
  END IF;

  -- Tombstones preserve only the durable issue identity and counters; all detail and PII-bearing
  -- fields are replaced before the event partitions and activity history are removed.
  UPDATE error_issues AS issue
     SET title = 'Expired issue',
         severity = 'low',
         exception_type = NULL,
         first_release_id = NULL,
         last_release_id = NULL,
         assigned_user_id = NULL,
         acknowledged_at = NULL,
         resolved_at = NULL,
         ignored_at = NULL,
         metadata = '{}'::jsonb,
         tombstoned_at = p_now
   WHERE issue.status IN ('resolved', 'ignored')
     AND issue.last_seen_at < p_cutoff
     AND issue.tombstoned_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM error_events AS event
        WHERE event.issue_id = issue.id AND event.received_at >= p_cutoff
     )
     AND NOT EXISTS (
       SELECT 1 FROM error_events_v2 AS event
        WHERE event.issue_id = issue.id AND event.first_indexed_at >= p_cutoff
     );
  GET DIAGNOSTICS changed = ROW_COUNT;
  closed_issues_tombstoned := changed;

  DELETE FROM error_issue_activity WHERE occurred_at < p_cutoff;
  DELETE FROM ingest_dead_letters WHERE received_at < p_cutoff;
  UPDATE alert_deliveries
     SET provider_message_id = NULL,
         failure_code = NULL,
         metadata = '{}'::jsonb,
         tombstoned_at = p_now
   WHERE requested_at < p_cutoff
     AND (delivered_at IS NOT NULL OR failed_at IS NOT NULL)
     AND tombstoned_at IS NULL;

  -- OM-51 tables are optional at P2; purge at most 1,000 old rows per table per invocation.
  FOREACH optional_table IN ARRAY ARRAY['ingest_provenance_minute', 'ingest_request_minute'] LOOP
    IF to_regclass(format('public.%I', optional_table)) IS NOT NULL THEN
      EXECUTE format(
        'WITH batch AS (
           SELECT ctid FROM public.%I
            WHERE bucket < $1
            ORDER BY bucket, ctid
            LIMIT 1000
            FOR UPDATE SKIP LOCKED
         )
         DELETE FROM public.%I AS target USING batch WHERE target.ctid = batch.ctid',
        optional_table,
        optional_table
      ) USING p_cutoff;
      GET DIAGNOSTICS changed = ROW_COUNT;
      IF optional_table = 'ingest_provenance_minute' THEN
        provenance_minute_deleted := changed;
      ELSE
        request_minute_deleted := changed;
      END IF;
    END IF;
  END LOOP;

  FOREACH child_name IN ARRAY partitions LOOP
    EXECUTE format('DROP TABLE public.%I', child_name);
  END LOOP;

  IF has_legacy_envelope_partition THEN
    ALTER TABLE ingest_processing
      ADD CONSTRAINT ingest_processing_envelope_id_envelope_received_at_fkey
      FOREIGN KEY (envelope_id, envelope_received_at)
      REFERENCES ingest_envelopes (id, received_at) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF has_v2_envelope_partition THEN
    ALTER TABLE ingest_processing_v2
      ADD CONSTRAINT ingest_processing_v2_envelope_id_envelope_first_indexed_at_fkey
      FOREIGN KEY (envelope_id, envelope_first_indexed_at)
      REFERENCES ingest_envelopes_v2 (id, first_indexed_at) ON DELETE RESTRICT NOT VALID;
  END IF;

  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION run_daily_error_retention(timestamptz, timestamptz, boolean) FROM PUBLIC;

DO $$
DECLARE
  retention_role record;
BEGIN
  SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
    INTO retention_role
    FROM pg_roles
   WHERE rolname = 'ops_retention_job';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPS_RETENTION_ROLE_REQUIRED';
  END IF;
  IF retention_role.rolcanlogin
     OR retention_role.rolsuper
     OR retention_role.rolcreatedb
     OR retention_role.rolcreaterole
     OR retention_role.rolreplication
     OR retention_role.rolbypassrls THEN
    RAISE EXCEPTION 'OPS_RETENTION_ROLE_UNSAFE';
  END IF;
  GRANT EXECUTE ON FUNCTION run_daily_error_retention(timestamptz, timestamptz, boolean)
    TO ops_retention_job;
END
$$;
