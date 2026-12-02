CREATE TABLE IF NOT EXISTS realtime_metric_ingest_dedup (
  bucket_date date NOT NULL,
  ingest_client_id uuid NOT NULL REFERENCES ingest_clients(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL,
  payload_hash char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_date, ingest_client_id, idempotency_key)
) PARTITION BY RANGE (bucket_date);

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

SELECT ensure_realtime_metric_dedup_partitions();

CREATE TABLE IF NOT EXISTS realtime_browser_metric_buckets (
  bucket_start timestamptz NOT NULL,
  portal text NOT NULL CHECK (portal IN ('staff', 'esp')),
  release_sha char(40) NOT NULL CHECK (release_sha ~ '^[a-f0-9]{40}$'),
  config_digest text NOT NULL DEFAULT '' CHECK (config_digest = '' OR config_digest ~ '^[a-f0-9]{8,64}$'),
  role_bucket text NOT NULL CHECK (
    role_bucket IN ('admin', 'teacher', 'accounting', 'office', 'parent', 'student', 'anonymous', 'other')
  ),
  v2_bundle_enabled boolean NOT NULL,
  authenticated_context boolean NOT NULL,
  sample_reports bigint NOT NULL DEFAULT 0 CHECK (sample_reports >= 0),

  -- 58 additive counters; nested client groups are flattened into stable SQL names.
  v2_stream_opens bigint NOT NULL DEFAULT 0,
  v2_stream_closes bigint NOT NULL DEFAULT 0,
  v2_stream_reconnects bigint NOT NULL DEFAULT 0,
  v1_stream_opens bigint NOT NULL DEFAULT 0,
  v1_stream_closes bigint NOT NULL DEFAULT 0,
  v2_close_normal bigint NOT NULL DEFAULT 0,
  v2_close_error bigint NOT NULL DEFAULT 0,
  v2_close_lease_expiry bigint NOT NULL DEFAULT 0,
  v2_close_outage bigint NOT NULL DEFAULT 0,
  v2_close_owner_switch bigint NOT NULL DEFAULT 0,
  v2_close_auth bigint NOT NULL DEFAULT 0,
  v2_close_cap429 bigint NOT NULL DEFAULT 0,
  v2_close_access_reset bigint NOT NULL DEFAULT 0,
  v2_close_unmount bigint NOT NULL DEFAULT 0,
  owner_switches_to_v2 bigint NOT NULL DEFAULT 0,
  owner_switches_to_v1 bigint NOT NULL DEFAULT 0,
  owner_flap_cycles bigint NOT NULL DEFAULT 0,
  fallback_to_v1_watchdog bigint NOT NULL DEFAULT 0,
  fallback_to_v1_auth bigint NOT NULL DEFAULT 0,
  fallback_to_v1_capacity bigint NOT NULL DEFAULT 0,
  fallback_to_v1_degraded bigint NOT NULL DEFAULT 0,
  fallback_to_v1_unmanaged bigint NOT NULL DEFAULT 0,
  fallback_to_poll bigint NOT NULL DEFAULT 0,
  fallback_413 bigint NOT NULL DEFAULT 0,
  capability_missing bigint NOT NULL DEFAULT 0,
  recovery_probe_attempts bigint NOT NULL DEFAULT 0,
  recovery_probe_successes bigint NOT NULL DEFAULT 0,
  recovery_probe_failures bigint NOT NULL DEFAULT 0,
  subscription_posts_ok bigint NOT NULL DEFAULT 0,
  subscription_posts_superseded bigint NOT NULL DEFAULT 0,
  subscription_posts_409 bigint NOT NULL DEFAULT 0,
  subscription_posts_413 bigint NOT NULL DEFAULT 0,
  subscription_posts_429 bigint NOT NULL DEFAULT 0,
  subscription_posts_other_4xx bigint NOT NULL DEFAULT 0,
  subscription_posts_5xx bigint NOT NULL DEFAULT 0,
  subscription_posts_aborted bigint NOT NULL DEFAULT 0,
  subscription_posts_network_error bigint NOT NULL DEFAULT 0,
  watchdog_resends bigint NOT NULL DEFAULT 0,
  other_realtime_http_requests bigint NOT NULL DEFAULT 0,
  http_401 bigint NOT NULL DEFAULT 0,
  http_403 bigint NOT NULL DEFAULT 0,
  http_429 bigint NOT NULL DEFAULT 0,
  http_503 bigint NOT NULL DEFAULT 0,
  other_realtime_http_5xx bigint NOT NULL DEFAULT 0,
  v2_snapshots bigint NOT NULL DEFAULT 0,
  v2_snapshot_topics bigint NOT NULL DEFAULT 0,
  v2_snapshot_legacy bigint NOT NULL DEFAULT 0,
  v1_snapshots bigint NOT NULL DEFAULT 0,
  topic_changes bigint NOT NULL DEFAULT 0,
  legacy_frames bigint NOT NULL DEFAULT 0,
  config_frames bigint NOT NULL DEFAULT 0,
  store_resets bigint NOT NULL DEFAULT 0,
  out_of_order bigint NOT NULL DEFAULT 0,
  duplicates bigint NOT NULL DEFAULT 0,
  resyncs bigint NOT NULL DEFAULT 0,
  query_families_invalidated bigint NOT NULL DEFAULT 0,
  visible_refetches_scheduled bigint NOT NULL DEFAULT 0,
  safety_reconciliations bigint NOT NULL DEFAULT 0,

  subscription_generation_lag_ms_count bigint NOT NULL DEFAULT 0,
  subscription_generation_lag_ms_sum_ms bigint NOT NULL DEFAULT 0,
  subscription_generation_lag_ms_max_ms bigint NOT NULL DEFAULT 0,
  subscription_generation_lag_ms_buckets bigint[] NOT NULL DEFAULT ARRAY[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]::bigint[],
  event_touch_to_receipt_ms_count bigint NOT NULL DEFAULT 0,
  event_touch_to_receipt_ms_sum_ms bigint NOT NULL DEFAULT 0,
  event_touch_to_receipt_ms_max_ms bigint NOT NULL DEFAULT 0,
  event_touch_to_receipt_ms_buckets bigint[] NOT NULL DEFAULT ARRAY[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]::bigint[],
  receipt_to_query_settled_ms_count bigint NOT NULL DEFAULT 0,
  receipt_to_query_settled_ms_sum_ms bigint NOT NULL DEFAULT 0,
  receipt_to_query_settled_ms_max_ms bigint NOT NULL DEFAULT 0,
  receipt_to_query_settled_ms_buckets bigint[] NOT NULL DEFAULT ARRAY[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]::bigint[],
  event_touch_to_query_settled_ms_count bigint NOT NULL DEFAULT 0,
  event_touch_to_query_settled_ms_sum_ms bigint NOT NULL DEFAULT 0,
  event_touch_to_query_settled_ms_max_ms bigint NOT NULL DEFAULT 0,
  event_touch_to_query_settled_ms_buckets bigint[] NOT NULL DEFAULT ARRAY[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]::bigint[],

  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT realtime_browser_metric_buckets_nonnegative_histograms_check CHECK (
    subscription_generation_lag_ms_count >= 0 AND
    subscription_generation_lag_ms_sum_ms >= 0 AND
    subscription_generation_lag_ms_max_ms >= 0 AND
    cardinality(subscription_generation_lag_ms_buckets) = 12 AND
    array_lower(subscription_generation_lag_ms_buckets, 1) = 1 AND
    event_touch_to_receipt_ms_count >= 0 AND
    event_touch_to_receipt_ms_sum_ms >= 0 AND
    event_touch_to_receipt_ms_max_ms >= 0 AND
    cardinality(event_touch_to_receipt_ms_buckets) = 12 AND
    array_lower(event_touch_to_receipt_ms_buckets, 1) = 1 AND
    receipt_to_query_settled_ms_count >= 0 AND
    receipt_to_query_settled_ms_sum_ms >= 0 AND
    receipt_to_query_settled_ms_max_ms >= 0 AND
    cardinality(receipt_to_query_settled_ms_buckets) = 12 AND
    array_lower(receipt_to_query_settled_ms_buckets, 1) = 1 AND
    event_touch_to_query_settled_ms_count >= 0 AND
    event_touch_to_query_settled_ms_sum_ms >= 0 AND
    event_touch_to_query_settled_ms_max_ms >= 0 AND
    cardinality(event_touch_to_query_settled_ms_buckets) = 12 AND
    array_lower(event_touch_to_query_settled_ms_buckets, 1) = 1
  ),
  PRIMARY KEY (
    bucket_start,
    portal,
    release_sha,
    config_digest,
    role_bucket,
    v2_bundle_enabled,
    authenticated_context
  )
);

CREATE INDEX IF NOT EXISTS realtime_browser_metric_buckets_time_idx
  ON realtime_browser_metric_buckets (bucket_start DESC, portal, authenticated_context);
