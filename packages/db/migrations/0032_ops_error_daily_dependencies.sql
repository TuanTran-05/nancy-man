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
