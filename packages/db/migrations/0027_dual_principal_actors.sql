-- OM-13: dual-principal actors (ops_user | platform_staff). Additive; legacy inserts keep working.

-- error_issue_activity.actor
ALTER TABLE error_issue_activity
  ADD COLUMN IF NOT EXISTS actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS actor_session_ref text;
ALTER TABLE error_issue_activity ADD CONSTRAINT error_issue_activity_actor_principal_check
  CHECK ((actor_kind = 'ops_user' AND actor_platform_uid IS NULL AND actor_session_ref IS NULL) OR (actor_kind = 'platform_staff' AND actor_user_id IS NULL AND actor_platform_uid IS NOT NULL AND actor_session_ref IS NOT NULL));

-- error_issues.assigned
ALTER TABLE error_issues
  ADD COLUMN IF NOT EXISTS assigned_kind text NOT NULL DEFAULT 'ops_user' CHECK (assigned_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS assigned_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS assigned_session_ref text;
ALTER TABLE error_issues ADD CONSTRAINT error_issues_assigned_principal_check
  CHECK ((assigned_kind = 'ops_user' AND assigned_platform_uid IS NULL AND assigned_session_ref IS NULL) OR (assigned_kind = 'platform_staff' AND assigned_user_id IS NULL AND assigned_platform_uid IS NOT NULL AND assigned_session_ref IS NOT NULL));

-- incidents.declared_by
ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS declared_by_kind text NOT NULL DEFAULT 'ops_user' CHECK (declared_by_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS declared_by_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS declared_by_session_ref text;
ALTER TABLE incidents ADD CONSTRAINT incidents_declared_by_principal_check
  CHECK ((declared_by_kind = 'ops_user' AND declared_by_platform_uid IS NULL AND declared_by_session_ref IS NULL) OR (declared_by_kind = 'platform_staff' AND declared_by_user_id IS NULL AND declared_by_platform_uid IS NOT NULL AND declared_by_session_ref IS NOT NULL));

-- incident_issues.linked_by
ALTER TABLE incident_issues
  ADD COLUMN IF NOT EXISTS linked_by_kind text NOT NULL DEFAULT 'ops_user' CHECK (linked_by_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS linked_by_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS linked_by_session_ref text;
ALTER TABLE incident_issues ADD CONSTRAINT incident_issues_linked_by_principal_check
  CHECK ((linked_by_kind = 'ops_user' AND linked_by_platform_uid IS NULL AND linked_by_session_ref IS NULL) OR (linked_by_kind = 'platform_staff' AND linked_by_user_id IS NULL AND linked_by_platform_uid IS NOT NULL AND linked_by_session_ref IS NOT NULL));

-- ops_config_changes.actor
ALTER TABLE ops_config_changes
  ADD COLUMN IF NOT EXISTS actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS actor_session_ref text;
ALTER TABLE ops_config_changes ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE ops_config_changes ALTER COLUMN actor_session_id DROP NOT NULL;
ALTER TABLE ops_config_changes ADD CONSTRAINT ops_config_changes_actor_principal_check
  CHECK ((actor_kind = 'ops_user' AND actor_platform_uid IS NULL AND actor_session_ref IS NULL AND actor_user_id IS NOT NULL AND actor_session_id IS NOT NULL) OR (actor_kind = 'platform_staff' AND actor_user_id IS NULL AND actor_session_id IS NULL AND actor_platform_uid IS NOT NULL AND actor_session_ref IS NOT NULL));

-- ops_config_runs.actor
ALTER TABLE ops_config_runs
  ADD COLUMN IF NOT EXISTS actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS actor_session_ref text;
ALTER TABLE ops_config_runs ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE ops_config_runs ALTER COLUMN actor_session_id DROP NOT NULL;
ALTER TABLE ops_config_runs ADD CONSTRAINT ops_config_runs_actor_principal_check
  CHECK ((actor_kind = 'ops_user' AND actor_platform_uid IS NULL AND actor_session_ref IS NULL AND actor_user_id IS NOT NULL AND actor_session_id IS NOT NULL) OR (actor_kind = 'platform_staff' AND actor_user_id IS NULL AND actor_session_id IS NULL AND actor_platform_uid IS NOT NULL AND actor_session_ref IS NOT NULL));

-- sql_executions.actor
ALTER TABLE sql_executions
  ADD COLUMN IF NOT EXISTS actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS actor_session_ref text;
ALTER TABLE sql_executions ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE sql_executions ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE sql_executions ADD CONSTRAINT sql_executions_actor_principal_check
  CHECK ((actor_kind = 'ops_user' AND actor_platform_uid IS NULL AND actor_session_ref IS NULL AND actor_user_id IS NOT NULL AND session_id IS NOT NULL) OR (actor_kind = 'platform_staff' AND actor_user_id IS NULL AND session_id IS NULL AND actor_platform_uid IS NOT NULL AND actor_session_ref IS NOT NULL));

-- Drop the pre-OM-13 ack/clear pair checks first (before any new constraint exists, so none can be
-- dropped by mistake); the widened pair checks are re-added at the end.
DO $$
DECLARE constraint_row record;
BEGIN
  FOR constraint_row IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'ops_config_application_blocks'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%acknowledged_actor_user_id%'
           OR pg_get_constraintdef(oid) LIKE '%cleared_actor_user_id%')
      AND conname NOT LIKE '%_principal_check'
  LOOP
    EXECUTE format('ALTER TABLE ops_config_application_blocks DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END $$;

-- ops_config_application_blocks.blocked_actor
ALTER TABLE ops_config_application_blocks
  ADD COLUMN IF NOT EXISTS blocked_actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (blocked_actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS blocked_actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS blocked_actor_session_ref text;
ALTER TABLE ops_config_application_blocks ALTER COLUMN blocked_actor_user_id DROP NOT NULL;
ALTER TABLE ops_config_application_blocks ADD CONSTRAINT ops_config_application_blocks_blocked_actor_principal_check
  CHECK ((blocked_actor_kind = 'ops_user' AND blocked_actor_platform_uid IS NULL AND blocked_actor_session_ref IS NULL AND blocked_actor_user_id IS NOT NULL) OR (blocked_actor_kind = 'platform_staff' AND blocked_actor_user_id IS NULL AND blocked_actor_platform_uid IS NOT NULL AND blocked_actor_session_ref IS NOT NULL));

-- ops_config_application_blocks.acknowledged_actor
ALTER TABLE ops_config_application_blocks
  ADD COLUMN IF NOT EXISTS acknowledged_actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (acknowledged_actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS acknowledged_actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS acknowledged_actor_session_ref text;
ALTER TABLE ops_config_application_blocks ADD CONSTRAINT ops_config_app_blocks_ack_actor_principal_check
  CHECK ((acknowledged_actor_kind = 'ops_user' AND acknowledged_actor_platform_uid IS NULL AND acknowledged_actor_session_ref IS NULL) OR (acknowledged_actor_kind = 'platform_staff' AND acknowledged_actor_user_id IS NULL AND acknowledged_actor_platform_uid IS NOT NULL AND acknowledged_actor_session_ref IS NOT NULL));

-- ops_config_application_blocks.cleared_actor
ALTER TABLE ops_config_application_blocks
  ADD COLUMN IF NOT EXISTS cleared_actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (cleared_actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS cleared_actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS cleared_actor_session_ref text;
ALTER TABLE ops_config_application_blocks ADD CONSTRAINT ops_config_application_blocks_cleared_actor_principal_check
  CHECK ((cleared_actor_kind = 'ops_user' AND cleared_actor_platform_uid IS NULL AND cleared_actor_session_ref IS NULL) OR (cleared_actor_kind = 'platform_staff' AND cleared_actor_user_id IS NULL AND cleared_actor_platform_uid IS NOT NULL AND cleared_actor_session_ref IS NOT NULL));

ALTER TABLE ops_config_application_blocks
  ADD CONSTRAINT ops_config_application_blocks_acknowledged_pair_check
  CHECK ((acknowledged_actor_user_id IS NOT NULL OR acknowledged_actor_platform_uid IS NOT NULL) = (acknowledged_at IS NOT NULL)),
  ADD CONSTRAINT ops_config_application_blocks_cleared_pair_check
  CHECK (
    ((cleared_actor_user_id IS NOT NULL OR cleared_actor_platform_uid IS NOT NULL) = (cleared_at IS NOT NULL))
    AND (
      (cleared_at IS NULL AND clear_remediation_summary IS NULL)
      OR (cleared_at IS NOT NULL AND char_length(btrim(clear_remediation_summary)) BETWEEN 3 AND 2000)
    )
  );
