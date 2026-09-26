\set ON_ERROR_STOP on

\if :{?ops_database_name}
\else
  \echo 'ops_database_name is required'
  \quit
\endif
\if :{?ops_business_schemas}
\else
  \echo 'ops_business_schemas is required'
  \quit
\endif
\if :{?ops_schema_owner_role}
\else
  \echo 'ops_schema_owner_role is required'
  \quit
\endif
\if :{?ops_browser_login}
\else
  \echo 'ops_browser_login is required'
  \quit
\endif
\if :{?ops_target_id}
\else
  \echo 'ops_target_id is required and must be edutrack_production or ops'
  \quit
\endif
\if :{?ops_browser_password_verifier}
\else
  \echo 'ops_browser_password_verifier is required'
  \quit
\endif
\if :{?ops_revoke_public_privileges}
\else
  \echo 'ops_revoke_public_privileges must be explicitly set to true'
  \quit
\endif
\if :ops_revoke_public_privileges
\else
  \echo 'ops_revoke_public_privileges must be true; PUBLIC grants could otherwise bypass this role policy'
  \quit
\endif

BEGIN;

-- psql does not interpolate variables inside dollar-quoted DO bodies. Stage
-- quoted inputs as session-local, typed values before any provisioning block.
-- The browser password is SCRAM-derived client-side; only its verifier enters SQL.
CREATE TEMP TABLE ops_database_explorer_input (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  database_name text NOT NULL,
  business_schemas text[] NOT NULL,
  schema_owner_role text NOT NULL,
  browser_login text NOT NULL,
  target_id text NOT NULL,
  browser_password_verifier text
) ON COMMIT DROP;

INSERT INTO ops_database_explorer_input (
  database_name,
  business_schemas,
  schema_owner_role,
  browser_login,
  target_id,
  browser_password_verifier
) VALUES (
  :'ops_database_name',
  string_to_array(:'ops_business_schemas', ','),
  :'ops_schema_owner_role',
  :'ops_browser_login',
  :'ops_target_id',
  :'ops_browser_password_verifier'
);

DO $provisioning_preflight$
DECLARE
  input_database_name text;
  input_business_schemas text[];
  input_schema_owner text;
  input_browser_login text;
  input_target_id text;
  input_browser_password_verifier text;
  schema_name text;
  schema_count bigint;
  distinct_schema_count bigint;
  actual_schema_owner text;
BEGIN
  SELECT
    input.database_name,
    input.business_schemas,
    input.schema_owner_role,
    input.browser_login,
    input.target_id,
    input.browser_password_verifier
  INTO STRICT
    input_database_name,
    input_business_schemas,
    input_schema_owner,
    input_browser_login,
    input_target_id,
    input_browser_password_verifier
  FROM pg_temp.ops_database_explorer_input AS input;

  IF input_database_name !~ '^[a-z][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'ops_database_name must be a lower-case PostgreSQL identifier';
  END IF;
  IF current_database()::text <> input_database_name THEN
    RAISE EXCEPTION 'Provisioning database does not match ops_database_name';
  END IF;
  IF input_target_id NOT IN ('edutrack_production', 'ops') THEN
    RAISE EXCEPTION 'Ops browser target must be one of the approved targets';
  END IF;
  IF (input_target_id = 'edutrack_production'
      AND (input_database_name NOT IN ('edutrack_production', 'edutrack') OR input_browser_login <> 'ops_browser_edutrack'))
    OR (input_target_id = 'ops'
      AND (input_database_name <> 'edutrack_ops' OR input_browser_login <> 'ops_browser_ops')) THEN
    RAISE EXCEPTION 'Ops browser target, database, and login must match an approved target';
  END IF;
  IF input_browser_password_verifier IS NULL OR input_browser_password_verifier !~ '^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$' THEN
    RAISE EXCEPTION 'ops_browser_password_verifier must be a PostgreSQL SCRAM-SHA-256 verifier';
  END IF;
  IF cardinality(input_business_schemas) = 0 THEN
    RAISE EXCEPTION 'At least one business schema is required';
  END IF;
  SELECT count(*), count(DISTINCT btrim(schemas.schema_name))
  INTO schema_count, distinct_schema_count
  FROM unnest(input_business_schemas) AS schemas(schema_name);
  IF schema_count = 0 OR schema_count <> distinct_schema_count THEN
    RAISE EXCEPTION 'Business schema names must be non-empty and unique';
  END IF;

  -- Role membership cleanup names each recorded grantor. Require authority to
  -- revoke every such edge before any role or ACL mutation starts.
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND rolsuper
  ) THEN
    RAISE EXCEPTION 'Database Explorer provisioning requires a PostgreSQL superuser session';
  END IF;

  IF input_schema_owner !~ '^[a-z][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'ops_schema_owner_role must be a lower-case PostgreSQL identifier';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = input_schema_owner) THEN
    RAISE EXCEPTION 'Configured schema owner role does not exist';
  END IF;

  -- PostgreSQL 16 permits object-privilege GRANTED BY only for current_user,
  -- even for a superuser. Detect unapproved CREATE grants from other grantors
  -- now so provisioning fails before its first mutation and can be remediated
  -- in the original grantor's context.
  FOREACH schema_name IN ARRAY input_business_schemas LOOP
    schema_name := btrim(schema_name);
    IF schema_name !~ '^[a-z][a-z0-9_]{0,62}$' THEN
      RAISE EXCEPTION 'Business schema names must be lower-case PostgreSQL identifiers';
    END IF;
    IF schema_name IN ('_ops', 'pg_catalog', 'information_schema') THEN
      RAISE EXCEPTION 'Business schemas must not include protected schemas';
    END IF;
    SELECT actual_owner_role.rolname
    INTO actual_schema_owner
    FROM pg_namespace namespace
    JOIN pg_roles actual_owner_role ON actual_owner_role.oid = namespace.nspowner
    WHERE namespace.nspname = schema_name;
    IF actual_schema_owner IS NULL THEN
      RAISE EXCEPTION 'Configured business schema does not exist';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_namespace namespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))
      ) acl
      LEFT JOIN pg_roles grantee ON grantee.oid = acl.grantee
      WHERE namespace.nspname = schema_name
        AND acl.privilege_type = 'CREATE'
        AND (
          acl.grantee = 0
          OR grantee.rolname IS NULL
          OR grantee.rolname NOT IN (input_schema_owner, actual_schema_owner)
        )
        AND acl.grantor <> (SELECT oid FROM pg_roles WHERE rolname = current_user)
    ) THEN
      RAISE EXCEPTION 'Cannot reconcile CREATE ACL on business schema %: PG16 permits GRANTED BY only for current_user. Revoke the unexpected CREATE ACL as its grantor, then rerun provisioning; no role changes were applied', schema_name;
    END IF;
  END LOOP;
END
$provisioning_preflight$;

DO $roles$
DECLARE
  target_id text;
  other_browser_login text;
BEGIN
  SELECT input.target_id
  INTO STRICT target_id
  FROM pg_temp.ops_database_explorer_input AS input;

  -- The advisory lock is cluster-wide and serializes both target provisioning attempts.
  PERFORM pg_advisory_xact_lock(90260925, 6);

  other_browser_login := CASE target_id
    WHEN 'edutrack_production' THEN 'ops_browser_ops'
    WHEN 'ops' THEN 'ops_browser_edutrack'
    ELSE NULL
  END;
  IF other_browser_login IS NULL THEN
    RAISE EXCEPTION 'Ops browser target must be one of the approved targets';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_roles other_login
    JOIN pg_roles capability ON capability.rolname = 'ops_database_browser'
    WHERE other_login.rolname = other_browser_login
      AND pg_has_role(other_login.oid, capability.oid, 'member')
  ) THEN
    RAISE EXCEPTION 'ops_database_browser already provisioned for the other target';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_database_browser') THEN
    CREATE ROLE ops_database_browser NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE ops_database_browser NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$roles$;

REVOKE ALL PRIVILEGES ON DATABASE :"ops_database_name" FROM ops_database_browser;
REVOKE TEMPORARY ON DATABASE :"ops_database_name" FROM PUBLIC;

DO $logins$
DECLARE
  browser_login text;
  browser_password_verifier text;
  target_id text;
  membership record;
  capability_member record;
BEGIN
  SELECT input.browser_login, input.browser_password_verifier, input.target_id
  INTO STRICT browser_login, browser_password_verifier, target_id
  FROM pg_temp.ops_database_explorer_input AS input;

  IF target_id NOT IN ('edutrack_production', 'ops') THEN
    RAISE EXCEPTION 'Ops browser target must be one of the approved targets';
  END IF;
  IF (target_id = 'edutrack_production' AND browser_login <> 'ops_browser_edutrack')
    OR (target_id = 'ops' AND browser_login <> 'ops_browser_ops') THEN
    RAISE EXCEPTION 'Ops browser login does not match the approved target';
  END IF;

  -- Remove every direct member except this target LOGIN, including LOGINs,
  -- NOLOGIN groups, and grants recorded under a different grantor.
  FOR capability_member IN
    SELECT
      granted_role.rolname AS granted_role,
      member_role.rolname AS member_role,
      grantor.rolname AS grantor_role
    FROM pg_auth_members existing
    JOIN pg_roles granted_role ON granted_role.oid = existing.roleid
    JOIN pg_roles member_role ON member_role.oid = existing.member
    JOIN pg_roles grantor ON grantor.oid = existing.grantor
    WHERE granted_role.rolname = 'ops_database_browser'
      AND member_role.rolname <> browser_login
  LOOP
    EXECUTE format(
      'REVOKE %I FROM %I GRANTED BY %I CASCADE',
      capability_member.granted_role,
      capability_member.member_role,
      capability_member.grantor_role
    );
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = browser_login) THEN
    -- CREATE/ALTER ROLE accepts a pre-encrypted SCRAM verifier and stores it as-is.
    EXECUTE format(
      'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD %L',
      browser_login,
      browser_password_verifier
    );
  ELSE
    EXECUTE format(
      'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD %L',
      browser_login,
      browser_password_verifier
    );
  END IF;
  UPDATE pg_temp.ops_database_explorer_input SET browser_password_verifier = NULL;
  browser_password_verifier := NULL;

  -- Remove all direct memberships first; this also removes every inherited or SET path.
  FOR membership IN
    SELECT
      granted_role.rolname AS granted_role,
      member_role.rolname AS member_role,
      grantor.rolname AS grantor_role
    FROM pg_auth_members existing
    JOIN pg_roles granted_role ON granted_role.oid = existing.roleid
    JOIN pg_roles member_role ON member_role.oid = existing.member
    JOIN pg_roles grantor ON grantor.oid = existing.grantor
    WHERE member_role.rolname IN (browser_login, 'ops_database_browser')
  LOOP
    EXECUTE format(
      'REVOKE %I FROM %I GRANTED BY %I CASCADE',
      membership.granted_role,
      membership.member_role,
      membership.grantor_role
    );
  END LOOP;

  EXECUTE format('GRANT ops_database_browser TO %I WITH INHERIT TRUE, SET FALSE', browser_login);
  IF EXISTS (
    WITH RECURSIVE role_closure(role_oid) AS (
      SELECT existing.roleid
      FROM pg_auth_members existing
      JOIN pg_roles member_role ON member_role.oid = existing.member
      WHERE member_role.rolname = browser_login
      UNION
      SELECT member_edge.roleid
      FROM pg_auth_members AS member_edge
      JOIN role_closure parent ON parent.role_oid = member_edge.member
    )
    SELECT 1
    FROM role_closure reachable
    JOIN pg_roles role_name ON role_name.oid = reachable.role_oid
    WHERE role_name.rolname <> 'ops_database_browser'
  ) THEN
    RAISE EXCEPTION 'Ops browser login has an unexpected role membership';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_auth_members expected
    JOIN pg_roles member_role ON member_role.oid = expected.member
    JOIN pg_roles granted_role ON granted_role.oid = expected.roleid
    WHERE member_role.rolname = browser_login
      AND granted_role.rolname = 'ops_database_browser'
      AND expected.inherit_option
      AND NOT expected.set_option
      AND NOT expected.admin_option
  ) THEN
    RAISE EXCEPTION 'Ops browser login does not have the expected capability membership';
  END IF;
  IF (
    SELECT count(*)
    FROM pg_auth_members AS role_edge
    JOIN pg_roles granted_role ON granted_role.oid = role_edge.roleid
    WHERE granted_role.rolname = 'ops_database_browser'
  ) <> 1 OR EXISTS (
    SELECT 1
    FROM pg_auth_members AS role_edge
    JOIN pg_roles granted_role ON granted_role.oid = role_edge.roleid
    JOIN pg_roles member_role ON member_role.oid = role_edge.member
    WHERE granted_role.rolname = 'ops_database_browser'
      AND (
        member_role.rolname <> browser_login
        OR NOT role_edge.inherit_option
        OR role_edge.set_option
        OR role_edge.admin_option
      )
  ) THEN
    RAISE EXCEPTION 'ops_database_browser has an unexpected direct member or membership option';
  END IF;
END
$logins$;

-- Do not expose the capability grants until its direct membership is exact.
GRANT CONNECT ON DATABASE :"ops_database_name" TO ops_database_browser;
GRANT USAGE ON SCHEMA pg_catalog TO ops_database_browser;
REVOKE ALL PRIVILEGES ON DATABASE :"ops_database_name" FROM :"ops_browser_login";
ALTER ROLE :"ops_browser_login" SET default_transaction_read_only = 'on';
ALTER ROLE :"ops_browser_login" SET statement_timeout = '15s';
ALTER ROLE :"ops_browser_login" SET lock_timeout = '2s';
ALTER ROLE :"ops_browser_login" SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE :"ops_browser_login" SET search_path = 'pg_catalog';

DO $business_schemas$
DECLARE
  schema_name text;
  business_schemas text[];
  schema_owner text;
  actual_schema_owner text;
  owner_role text;
  browser_login text;
  schema_create_grant record;
  grantee_spec text;
  configured_owner_had_create boolean;
BEGIN
  SELECT input.business_schemas, input.schema_owner_role, input.browser_login
  INTO STRICT business_schemas, schema_owner, browser_login
  FROM pg_temp.ops_database_explorer_input AS input;

  IF schema_owner !~ '^[a-z][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'ops_schema_owner_role must be a lower-case PostgreSQL identifier';
  END IF;

  -- Per-schema revokes cannot cancel global defaults, so clear the global ACLs too.
  FOR owner_role IN
    SELECT DISTINCT candidate.rolname
    FROM pg_roles candidate
    WHERE candidate.rolname = schema_owner
       OR candidate.oid IN (
         SELECT namespace.nspowner
         FROM pg_namespace namespace
         WHERE namespace.nspname = '_ops'
            OR namespace.nspname IN (
              SELECT btrim(input_schema.schema_name)
              FROM unnest(business_schemas) AS input_schema(schema_name)
            )
       )
  LOOP
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM PUBLIC', owner_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM ops_database_browser', owner_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM %I', owner_role, browser_login);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM PUBLIC', owner_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM ops_database_browser', owner_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM %I', owner_role, browser_login);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', owner_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM ops_database_browser', owner_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM %I', owner_role, browser_login);
  END LOOP;

  FOREACH schema_name IN ARRAY business_schemas LOOP
    schema_name := btrim(schema_name);
    IF schema_name !~ '^[a-z][a-z0-9_]{0,62}$' THEN
      RAISE EXCEPTION 'Business schema names must be lower-case PostgreSQL identifiers';
    END IF;
    IF schema_name IN ('_ops', 'pg_catalog', 'information_schema') THEN
      RAISE EXCEPTION 'Business schemas must not include protected schema %', schema_name;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = schema_name) THEN
      RAISE EXCEPTION 'Business schema % does not exist', schema_name;
    END IF;
    SELECT actual_owner_role.rolname
    INTO actual_schema_owner
    FROM pg_namespace namespace
    JOIN pg_roles actual_owner_role ON actual_owner_role.oid = namespace.nspowner
    WHERE namespace.nspname = schema_name;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = schema_owner) THEN
      RAISE EXCEPTION 'Configured schema owner role % does not exist', schema_owner;
    END IF;

    SELECT has_schema_privilege(schema_owner, schema_name, 'CREATE')
    INTO configured_owner_had_create;

    -- Remove direct CREATE ACL entries for PUBLIC and every role except the
    -- configured owner and the actual schema owner. aclexplode identifies the
    -- grantee and grantor for each ACL entry so grants from any owner are seen.
    FOR schema_create_grant IN
      SELECT
        acl.grantee,
        grantee.rolname AS grantee_role
      FROM pg_namespace namespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))
      ) acl
      LEFT JOIN pg_roles grantee ON grantee.oid = acl.grantee
      WHERE namespace.nspname = schema_name
        AND acl.privilege_type = 'CREATE'
        AND (
          acl.grantee = 0
          OR grantee.rolname IS NULL
          OR grantee.rolname NOT IN (schema_owner, actual_schema_owner)
        )
    LOOP
      grantee_spec := CASE
        WHEN schema_create_grant.grantee = 0 THEN 'PUBLIC'
        ELSE format('%I', schema_create_grant.grantee_role)
      END;
      IF grantee_spec IS NULL THEN
        RAISE EXCEPTION 'Could not identify a CREATE grantee on schema %', schema_name;
      END IF;
      -- The preflight proved each unexpected entry was granted by
      -- current_user. Omit GRANTED BY: PostgreSQL 16 rejects a different
      -- object-privilege grantor even when this session is superuser.
      EXECUTE format(
        'REVOKE CREATE ON SCHEMA %I FROM %s CASCADE',
        schema_name,
        grantee_spec
      );
    END LOOP;

    -- Preserve the configured owner’s previous ability if it came only through
    -- PUBLIC or an unapproved group whose CREATE grant was removed above.
    IF configured_owner_had_create AND actual_schema_owner <> schema_owner THEN
      EXECUTE format('GRANT CREATE ON SCHEMA %I TO %I', schema_name, schema_owner);
    END IF;

    -- Fail before commit if role membership still gives an unapproved role
    -- CREATE through an approved owner or any remaining ACL grant.
    IF EXISTS (
      SELECT 1
      FROM pg_namespace namespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))
      ) acl
      WHERE namespace.nspname = schema_name
        AND acl.privilege_type = 'CREATE'
        AND (
          acl.grantee = 0
          OR NOT EXISTS (
            SELECT 1
            FROM pg_roles approved
            WHERE approved.oid = acl.grantee
              AND approved.rolname IN (schema_owner, actual_schema_owner)
          )
          OR (
            acl.grantee <> 0
            AND EXISTS (
              SELECT 1
              FROM pg_roles candidate
              WHERE NOT candidate.rolsuper
                AND candidate.rolname NOT IN (schema_owner, actual_schema_owner)
                AND (
                  candidate.oid = acl.grantee
                  OR pg_has_role(candidate.oid, acl.grantee, 'USAGE')
                  OR pg_has_role(candidate.oid, acl.grantee, 'SET')
                )
            )
          )
        )
    ) THEN
      RAISE EXCEPTION 'Business schema % has an unexpected effective CREATE privilege route', schema_name;
    END IF;

    -- Revoke inherited PUBLIC permissions
    EXECUTE format('REVOKE ALL PRIVILEGES ON SCHEMA %I FROM ops_database_browser', schema_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON SCHEMA %I FROM %I', schema_name, browser_login);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM ops_database_browser', schema_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM %I', schema_name, browser_login);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I FROM ops_database_browser', schema_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I FROM %I', schema_name, browser_login);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA %I FROM ops_database_browser', schema_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA %I FROM %I', schema_name, browser_login);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO ops_database_browser', schema_name);

    -- Clean both the configured owner and the actual schema owner when they differ.
    FOR owner_role IN
      SELECT DISTINCT candidate.rolname
      FROM pg_roles candidate
      WHERE candidate.rolname = schema_owner
         OR candidate.oid = (SELECT namespace.nspowner FROM pg_namespace namespace WHERE namespace.nspname = schema_name)
    LOOP
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', owner_role, schema_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM ops_database_browser', owner_role, schema_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', owner_role, schema_name, browser_login);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', owner_role, schema_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM ops_database_browser', owner_role, schema_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', owner_role, schema_name, browser_login);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', owner_role, schema_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE EXECUTE ON FUNCTIONS FROM ops_database_browser', owner_role, schema_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE EXECUTE ON FUNCTIONS FROM %I', owner_role, schema_name, browser_login);
    END LOOP;
  END LOOP;
END
$business_schemas$;

DO $ops_schema$
DECLARE
  schema_owner text;
  browser_login text;
  owner_role text;
BEGIN
  SELECT input.schema_owner_role, input.browser_login
  INTO STRICT schema_owner, browser_login
  FROM pg_temp.ops_database_explorer_input AS input;

  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '_ops') THEN
    REVOKE ALL ON SCHEMA _ops FROM PUBLIC;
    REVOKE ALL ON SCHEMA _ops FROM ops_database_browser;
    EXECUTE format('REVOKE ALL ON SCHEMA _ops FROM %I', browser_login);
    REVOKE ALL ON ALL TABLES IN SCHEMA _ops FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA _ops FROM ops_database_browser;
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA _ops FROM %I', browser_login);
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA _ops FROM PUBLIC;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA _ops FROM ops_database_browser;
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA _ops FROM %I', browser_login);
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA _ops FROM PUBLIC;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA _ops FROM ops_database_browser;
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA _ops FROM %I', browser_login);
    FOR owner_role IN
      SELECT DISTINCT candidate.rolname
      FROM pg_roles candidate
      WHERE candidate.rolname = schema_owner
         OR candidate.oid = (SELECT namespace.nspowner FROM pg_namespace namespace WHERE namespace.nspname = '_ops')
    LOOP
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE ALL ON TABLES FROM PUBLIC', owner_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE ALL ON TABLES FROM ops_database_browser', owner_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE ALL ON TABLES FROM %I', owner_role, browser_login);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE ALL ON SEQUENCES FROM PUBLIC', owner_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE ALL ON SEQUENCES FROM ops_database_browser', owner_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE ALL ON SEQUENCES FROM %I', owner_role, browser_login);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', owner_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE EXECUTE ON FUNCTIONS FROM ops_database_browser', owner_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA _ops REVOKE EXECUTE ON FUNCTIONS FROM %I', owner_role, browser_login);
    END LOOP;
  END IF;
END
$ops_schema$;

COMMIT;
