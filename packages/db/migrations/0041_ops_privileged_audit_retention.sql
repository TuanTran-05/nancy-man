-- OM-37R: the retention login inherits this NOLOGIN capability role. Keep the grant set narrow:
-- audit deletion cascades only to the privileged outbox and deliveries through their existing FKs.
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
END
$$;

REVOKE ALL ON TABLE ops_feature_flags FROM ops_retention_job;
REVOKE ALL ON TABLE ops_privileged_operations FROM ops_retention_job;
REVOKE ALL ON TABLE ops_privileged_audit_entries FROM ops_retention_job;
REVOKE ALL ON TABLE ops_privileged_audit_anchor FROM ops_retention_job;

GRANT SELECT ON TABLE ops_feature_flags TO ops_retention_job;
GRANT SELECT ON TABLE ops_privileged_operations TO ops_retention_job;
GRANT UPDATE (
  actor_ref,
  actor_session_digest,
  actor_display,
  safe_target,
  subject_digest,
  request_id,
  reason_code
) ON TABLE ops_privileged_operations TO ops_retention_job;
GRANT SELECT, DELETE ON TABLE ops_privileged_audit_entries TO ops_retention_job;
GRANT SELECT, INSERT, UPDATE ON TABLE ops_privileged_audit_anchor TO ops_retention_job;

-- No direct grants on ops_privileged_outbox or alert_deliveries are needed: deleting an expired
-- audit entry invokes the existing ON DELETE CASCADE constraints as their owning relation does.
