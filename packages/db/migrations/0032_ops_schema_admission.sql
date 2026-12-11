-- OM-27a: single-row schema generation + shared admission gate for the issue-store expand/switch.
-- Additive only. Writers hold the shared advisory lock until commit; the switch takes it exclusively.
CREATE TABLE IF NOT EXISTS ops_schema_generation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  admission text NOT NULL CHECK (admission IN ('open', 'closed')),
  schema_version smallint NOT NULL CHECK (schema_version IN (1, 2)),
  epoch bigint NOT NULL CHECK (epoch >= 1),
  changed_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO ops_schema_generation (singleton, admission, schema_version, epoch)
VALUES (true, 'open', 1, 1)
ON CONFLICT (singleton) DO NOTHING;

-- Fixed bigint key derived on the server so every role and every daemon uses the same lock.
CREATE OR REPLACE FUNCTION ops_admission_lock_key()
RETURNS bigint
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$ SELECT hashtextextended('edutrack-ops-log-admission-v1', 0) $$;
