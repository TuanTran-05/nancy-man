-- OM-27a: daily-partitioned V2 copies of the envelope/event/processing tables (expand step).
-- Nothing reads or writes these yet (schema stays 1). first_indexed_at is the immutable first-index
-- instant: for envelopes it equals received_at, for events it is written once at the first insert.
CREATE TABLE IF NOT EXISTS ingest_envelopes_v2 (
  id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  first_indexed_at timestamptz NOT NULL,
  ingest_client_id uuid NOT NULL REFERENCES ingest_clients(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL,
  event_id text NOT NULL,
  source text NOT NULL CHECK (source IN (
    'browser', 'api', 'database', 'document_store', 'job', 'provider', 'process', 'deployment', 'synthetic'
  )),
  request_id text,
  trace_id text,
  release_id uuid,
  payload jsonb NOT NULL,
  payload_hash char(64) NOT NULL,
  redacted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (id, first_indexed_at),
  CONSTRAINT ingest_envelopes_v2_first_indexed_is_received CHECK (first_indexed_at = received_at),
  FOREIGN KEY (ingest_client_id, idempotency_key)
    REFERENCES ingest_idempotency (ingest_client_id, idempotency_key) ON DELETE RESTRICT
) PARTITION BY RANGE (first_indexed_at);

CREATE INDEX IF NOT EXISTS ingest_envelopes_v2_event_idx
  ON ingest_envelopes_v2 (event_id, first_indexed_at DESC);
CREATE INDEX IF NOT EXISTS ingest_envelopes_v2_client_idx
  ON ingest_envelopes_v2 (ingest_client_id, first_indexed_at DESC);

CREATE TABLE IF NOT EXISTS error_events_v2 (
  id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  first_indexed_at timestamptz NOT NULL DEFAULT now(),
  event_id text NOT NULL,
  issue_id uuid NOT NULL REFERENCES error_issues(id) ON DELETE RESTRICT,
  ingest_client_id uuid NOT NULL REFERENCES ingest_clients(id) ON DELETE RESTRICT,
  source text NOT NULL CHECK (source IN (
    'browser', 'api', 'database', 'document_store', 'job', 'provider', 'process', 'deployment', 'synthetic'
  )),
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  request_id text,
  trace_id text,
  release_id uuid REFERENCES releases(id) ON DELETE RESTRICT,
  user_reference text,
  session_hash char(64),
  route text,
  method text,
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  error_code text,
  exception_type text,
  safe_message text NOT NULL,
  stack_trace text,
  component_stack text,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  breadcrumbs jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (id, first_indexed_at)
) PARTITION BY RANGE (first_indexed_at);

CREATE INDEX IF NOT EXISTS error_events_v2_issue_occurred_idx
  ON error_events_v2 (issue_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS error_events_v2_event_occurred_idx
  ON error_events_v2 (event_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS error_events_v2_request_occurred_idx
  ON error_events_v2 (request_id, occurred_at DESC)
  WHERE request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ingest_processing_v2 (
  envelope_id uuid NOT NULL,
  envelope_first_indexed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'claimed', 'processed', 'retrying', 'dead_lettered')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz,
  claimed_at timestamptz,
  claimed_by text,
  processed_at timestamptz,
  last_error_code text,
  last_error_detail text,
  completed_at timestamptz,
  PRIMARY KEY (envelope_id, envelope_first_indexed_at),
  FOREIGN KEY (envelope_id, envelope_first_indexed_at)
    REFERENCES ingest_envelopes_v2 (id, first_indexed_at) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS ingest_processing_v2_ready_idx
  ON ingest_processing_v2 (state, next_attempt_at, received_at);

-- Raw V2 records are append-only like the legacy ones (the legacy triggers are left untouched).
DROP TRIGGER IF EXISTS ingest_envelopes_v2_append_only ON ingest_envelopes_v2;
CREATE TRIGGER ingest_envelopes_v2_append_only
  BEFORE UPDATE OR DELETE ON ingest_envelopes_v2
  FOR EACH ROW EXECUTE FUNCTION reject_error_operations_mutation();

DROP TRIGGER IF EXISTS error_events_v2_append_only ON error_events_v2;
CREATE TRIGGER error_events_v2_append_only
  BEFORE UPDATE OR DELETE ON error_events_v2
  FOR EACH ROW EXECUTE FUNCTION reject_error_operations_mutation();

REVOKE UPDATE, DELETE ON ingest_envelopes_v2, error_events_v2 FROM PUBLIC;
