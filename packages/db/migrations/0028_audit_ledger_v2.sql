-- OM-13: audit ledger v2. v1 entries keep their hash; v2 hash covers formatVersion and actor.
ALTER TABLE ops_audit_entries
  ADD COLUMN IF NOT EXISTS format_version smallint NOT NULL DEFAULT 1 CHECK (format_version IN (1, 2)),
  ADD COLUMN IF NOT EXISTS actor_kind text NOT NULL DEFAULT 'ops_user' CHECK (actor_kind IN ('ops_user', 'platform_staff')),
  ADD COLUMN IF NOT EXISTS actor_platform_uid text REFERENCES platform_staff_identities(auth_uid) ON DELETE RESTRICT;

ALTER TABLE ops_audit_entries
  ADD CONSTRAINT ops_audit_entries_actor_principal_check
  CHECK (
    (actor_kind = 'ops_user' AND actor_platform_uid IS NULL)
    OR (actor_kind = 'platform_staff' AND actor_user_id IS NULL AND actor_platform_uid IS NOT NULL AND format_version = 2)
  );
