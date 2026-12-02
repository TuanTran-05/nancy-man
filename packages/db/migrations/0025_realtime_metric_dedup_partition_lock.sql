CREATE OR REPLACE FUNCTION ensure_realtime_metric_dedup_partitions(
  reference_date date DEFAULT current_date
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  day_offset integer;
  partition_date date;
  partition_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended('ops:realtime_metric_ingest_dedup:partition-ensure', 0)
  );

  FOR day_offset IN -2..7 LOOP
    partition_date := reference_date + day_offset;
    partition_name := 'realtime_metric_ingest_dedup_' || to_char(partition_date, 'YYYYMMDD');

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF realtime_metric_ingest_dedup FOR VALUES FROM (%L) TO (%L)',
      partition_name,
      partition_date,
      partition_date + 1
    );
  END LOOP;
END;
$$;
