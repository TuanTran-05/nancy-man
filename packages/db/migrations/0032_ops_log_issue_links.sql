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
