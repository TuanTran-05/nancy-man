-- OM-19b: durable counter of in-flight privileged writers. `freeze wait-drain` waits for zero
-- open reservations; admission (apps/api/src/runtime/freezeGate.ts) inserts before it re-reads the
-- DB freeze flag, so a writer that passes the re-read is always visible to wait-drain.
CREATE TABLE IF NOT EXISTS ops_privileged_reservations (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('config_apply', 'sql_mutation', 'workflow')),
  owner text NOT NULL CHECK (char_length(owner) BETWEEN 1 AND 255),
  -- run id / execution id, written BEFORE the IPC command is sent (holdUntil = 'reconciled').
  subject_ref text CHECK (subject_ref IS NULL OR char_length(subject_ref) BETWEEN 1 AND 255),
  started_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  finished_reason text CHECK (
    finished_reason IS NULL OR finished_reason IN (
      'completed', 'dispatch_failed', 'run_terminal', 'owner_restarted', 'operator_reconciled'
    )
  ),
  -- set when the command may have reached the agent/worker but the outcome is unknown; such a
  -- reservation is closed only by `edutrack-ops freeze reconcile --id <uuid> --reason <text>`.
  ambiguous_at timestamptz,
  CONSTRAINT ops_privileged_reservations_finished_pair CHECK ((finished_at IS NULL) = (finished_reason IS NULL))
);

CREATE INDEX IF NOT EXISTS ops_privileged_reservations_open_idx
  ON ops_privileged_reservations (started_at)
  WHERE finished_at IS NULL;
