#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly SCRIPT_DIRECTORY="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly REPOSITORY_ROOT="$(cd -- "${SCRIPT_DIRECTORY}/../.." && pwd)"
readonly INIT_SQL="${REPOSITORY_ROOT}/deploy/postgres/database-explorer-test-init.sql"
readonly FIXTURE_SQL="${REPOSITORY_ROOT}/deploy/postgres/database-explorer-test-fixtures.sql"
readonly PG_HOST='127.0.0.1'
readonly PG_PORT='56471'
readonly PG_USER='deploy'
readonly PG_ADMIN_DATABASE='postgres'
readonly WORKER_TEST='apps/sql-worker/src/security/databaseExplorerPostgres.integration.test.ts'
readonly API_TEST='apps/api/src/modules/database/databaseExplorerPostgres.integration.test.ts'
readonly INGEST_PROVENANCE_TEST='apps/api/src/modules/ingest/ingestProvenancePostgres.integration.test.ts'
OM51_DATABASE_NAME=''
OM51_RETENTION_ROLE_CREATED=false

if [ "$#" -eq 0 ]; then
  set -- "$WORKER_TEST" "$API_TEST"
fi
if [ "$#" -gt 1 ]; then
  for test_file in "$@"; do
    case "$test_file" in
      "$WORKER_TEST"|"$API_TEST"|"$INGEST_PROVENANCE_TEST") ;;
      *) printf 'database-explorer-postgres: unsupported test file: %s\n' "$test_file" >&2; exit 2 ;;
    esac
  done
  for test_file in "$@"; do
    bash "$0" "$test_file" || exit $?
  done
  exit 0
fi
case "$1" in
  "$WORKER_TEST"|"$API_TEST"|"$INGEST_PROVENANCE_TEST") ;;
  *) printf 'database-explorer-postgres: unsupported test file: %s\n' "$1" >&2; exit 2 ;;
esac

TEMP_ROOT=''
RUN_SUFFIX=''
OWNED_RESOURCES=false
TARGETS=(edutrack_production ops)
DATABASES=()
CAPABILITY_ROLES=()
BROWSER_LOGINS=()
STALE_ADMIN_ROLES=()
STALE_DEPENDENT_ROLES=()
UNEXPECTED_LOGIN_GROUPS=()
SCHEMA_OWNER_ROLE=''
CREATOR_ROLE=''

fail() {
  printf 'database-explorer-postgres: %s\n' "$1" >&2
  exit 2
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command is unavailable: $1"
}

psql_test_cluster() {
  psql --no-psqlrc --host="$PG_HOST" --port="$PG_PORT" --username="$PG_USER" \
    --set ON_ERROR_STOP=1 "$@"
}

cleanup() {
  local status=$?
  local database role index
  trap - EXIT INT TERM
  if [ "$OWNED_RESOURCES" = true ]; then
    for database in "${DATABASES[@]}"; do
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database}' AND pid <> pg_backend_pid()" \
        >/dev/null 2>&1 || true
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="DROP DATABASE IF EXISTS \"${database}\"" >/dev/null 2>&1 || true
    done
    for index in 0 1; do
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="REVOKE \"${CAPABILITY_ROLES[$index]}\" FROM \"${BROWSER_LOGINS[$index]}\" CASCADE" \
        >/dev/null 2>&1 || true
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="REVOKE \"${CAPABILITY_ROLES[$index]}\" FROM \"${STALE_ADMIN_ROLES[$index]}\" CASCADE" \
        >/dev/null 2>&1 || true
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="REVOKE \"${STALE_ADMIN_ROLES[$index]}\" FROM \"${STALE_DEPENDENT_ROLES[$index]}\" CASCADE" \
        >/dev/null 2>&1 || true
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="REVOKE pg_read_all_data FROM \"${BROWSER_LOGINS[$index]}\" CASCADE" \
        >/dev/null 2>&1 || true
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command="REVOKE \"${UNEXPECTED_LOGIN_GROUPS[$index]}\" FROM \"${BROWSER_LOGINS[$index]}\" CASCADE" \
        >/dev/null 2>&1 || true
    done
    for role in "${BROWSER_LOGINS[@]}" "${CAPABILITY_ROLES[@]}" \
      "${STALE_ADMIN_ROLES[@]}" "${STALE_DEPENDENT_ROLES[@]}" \
      "${UNEXPECTED_LOGIN_GROUPS[@]}" "$CREATOR_ROLE" "$SCHEMA_OWNER_ROLE"; do
      if [[ "$role" =~ ^orch_om34_[a-f0-9]{12}_[a-z_]+$ ]]; then
        psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
          --command="DROP ROLE IF EXISTS \"${role}\"" >/dev/null 2>&1 || true
      fi
    done
  fi
  if [ -n "$TEMP_ROOT" ] && [[ "$TEMP_ROOT" == "${TMPDIR:-/tmp}"/edx-database-explorer-om34.* ]]; then
    rm -rf -- "$TEMP_ROOT"
  fi
  exit "$status"
}

run_ingest_provenance_test() {
  local suffix database_name database_url
  require_command openssl
  require_command node
  require_command psql
  [ -x "${REPOSITORY_ROOT}/node_modules/.bin/vitest" ] || fail 'repo dependencies are not installed: node_modules/.bin/vitest is missing'

  suffix="$(openssl rand -hex 6)"
  database_name="orch_om51_${suffix}"
  OM51_DATABASE_NAME="$database_name"
  cleanup_ingest_provenance() {
    local status=$?
    trap - EXIT INT TERM
    psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
      --command="SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${OM51_DATABASE_NAME}' AND pid <> pg_backend_pid()" \
      >/dev/null 2>&1 || true
    psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
      --command="DROP DATABASE IF EXISTS \"${OM51_DATABASE_NAME}\"" >/dev/null 2>&1 || true
    if [ "$OM51_RETENTION_ROLE_CREATED" = true ]; then
      psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
        --command='DROP ROLE IF EXISTS ops_retention_job' >/dev/null 2>&1 || true
    fi
    exit "$status"
  }
  trap cleanup_ingest_provenance EXIT INT TERM
  local retention_role_state
  retention_role_state="$(psql_test_cluster --dbname="$PG_ADMIN_DATABASE" --tuples-only --no-align \
    --command="SELECT CASE WHEN rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls THEN 'unsafe' ELSE 'safe' END FROM pg_roles WHERE rolname = 'ops_retention_job'")"
  if [ -z "$retention_role_state" ]; then
    psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
      --command='CREATE ROLE ops_retention_job NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
    OM51_RETENTION_ROLE_CREATED=true
  elif [ "$retention_role_state" != safe ]; then
    fail 'shared ops_retention_job role is unsafe; no shared role was changed'
  fi
  psql_test_cluster --dbname="$PG_ADMIN_DATABASE" --command="CREATE DATABASE \"${database_name}\""
  database_url="postgres://${PG_USER}@${PG_HOST}:${PG_PORT}/${database_name}"
  cd -- "$REPOSITORY_ROOT"
  OM51_INGEST_PROVENANCE_TEST_DATABASE_URL="$database_url" \
    node_modules/.bin/vitest run --config vitest.database-explorer.integration.config.ts \
      "$INGEST_PROVENANCE_TEST"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

require_command openssl
require_command node
require_command psql
[ -x "${REPOSITORY_ROOT}/node_modules/.bin/vitest" ] || fail 'repo dependencies are not installed: node_modules/.bin/vitest is missing'

if [ "$1" = "$INGEST_PROVENANCE_TEST" ]; then
  run_ingest_provenance_test
  exit 0
fi

TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/edx-database-explorer-om34.XXXXXX")"
chmod 0700 "$TEMP_ROOT"
mkdir -m 0700 "$TEMP_ROOT/secrets"
RUN_SUFFIX="$(openssl rand -hex 6)"
SCHEMA_OWNER_ROLE="orch_om34_${RUN_SUFFIX}_schema_owner"
CREATOR_ROLE="orch_om34_${RUN_SUFFIX}_creator"

for target in "${TARGETS[@]}"; do
  if [ "$target" = edutrack_production ]; then
    suffix='platform'
  else
    suffix='ops'
  fi
  DATABASES+=("orch_om34_${RUN_SUFFIX}_${suffix}")
  CAPABILITY_ROLES+=("orch_om34_${RUN_SUFFIX}_${suffix}_browser")
  BROWSER_LOGINS+=("orch_om34_${RUN_SUFFIX}_${suffix}_login")
  STALE_ADMIN_ROLES+=("orch_om34_${RUN_SUFFIX}_${suffix}_stale_admin")
  STALE_DEPENDENT_ROLES+=("orch_om34_${RUN_SUFFIX}_${suffix}_stale_dependent")
  UNEXPECTED_LOGIN_GROUPS+=("orch_om34_${RUN_SUFFIX}_${suffix}_login_group")
done

openssl rand -hex 24 > "$TEMP_ROOT/secrets/browser-platform.password"
openssl rand -hex 24 > "$TEMP_ROOT/secrets/browser-ops.password"
openssl rand -hex 32 > "$TEMP_ROOT/secrets/worker-hmac"
openssl rand -base64 32 | tr -d '\r\n' > "$TEMP_ROOT/secrets/cursor-key"
chmod 0600 "$TEMP_ROOT/secrets/"*

cat > "$TEMP_ROOT/database-explorer-postgres-preflight.sql" <<'SQL'
\set ON_ERROR_STOP on
SELECT CASE WHEN
  NOT EXISTS (
    SELECT 1 FROM pg_database
    WHERE datname IN (:'platform_database', :'ops_database')
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = ANY(ARRAY[
      :'schema_owner_role', :'creator_role',
      :'platform_capability_role', :'platform_browser_login',
      :'platform_stale_admin_role', :'platform_stale_dependent_role',
      :'platform_unexpected_login_group', :'ops_capability_role',
      :'ops_browser_login', :'ops_stale_admin_role',
      :'ops_stale_dependent_role', :'ops_unexpected_login_group'
    ])
  )
THEN 'clear' ELSE 'collision' END;
SQL

PLATFORM_PASSWORD="$(tr -d '\r\n' < "$TEMP_ROOT/secrets/browser-platform.password")"
OPS_PASSWORD="$(tr -d '\r\n' < "$TEMP_ROOT/secrets/browser-ops.password")"
PREFLIGHT_RESULT="$(psql_test_cluster --dbname="$PG_ADMIN_DATABASE" --tuples-only --no-align \
  --set platform_database="${DATABASES[0]}" \
  --set ops_database="${DATABASES[1]}" \
  --set schema_owner_role="$SCHEMA_OWNER_ROLE" \
  --set creator_role="$CREATOR_ROLE" \
  --set platform_capability_role="${CAPABILITY_ROLES[0]}" \
  --set platform_browser_login="${BROWSER_LOGINS[0]}" \
  --set platform_stale_admin_role="${STALE_ADMIN_ROLES[0]}" \
  --set platform_stale_dependent_role="${STALE_DEPENDENT_ROLES[0]}" \
  --set platform_unexpected_login_group="${UNEXPECTED_LOGIN_GROUPS[0]}" \
  --set ops_capability_role="${CAPABILITY_ROLES[1]}" \
  --set ops_browser_login="${BROWSER_LOGINS[1]}" \
  --set ops_stale_admin_role="${STALE_ADMIN_ROLES[1]}" \
  --set ops_stale_dependent_role="${STALE_DEPENDENT_ROLES[1]}" \
  --set ops_unexpected_login_group="${UNEXPECTED_LOGIN_GROUPS[1]}" \
  --file="$TEMP_ROOT/database-explorer-postgres-preflight.sql")"
[ "$PREFLIGHT_RESULT" = clear ] || fail 'generated orch_om34 fixture names already exist; no shared resources were changed'
OWNED_RESOURCES=true

psql_test_cluster --dbname="$PG_ADMIN_DATABASE" \
  --set schema_owner_role="$SCHEMA_OWNER_ROLE" \
  --set creator_role="$CREATOR_ROLE" \
  --set platform_capability_role="${CAPABILITY_ROLES[0]}" \
  --set platform_browser_login="${BROWSER_LOGINS[0]}" \
  --set platform_browser_password="$PLATFORM_PASSWORD" \
  --set platform_stale_admin_role="${STALE_ADMIN_ROLES[0]}" \
  --set platform_stale_dependent_role="${STALE_DEPENDENT_ROLES[0]}" \
  --set platform_unexpected_login_group="${UNEXPECTED_LOGIN_GROUPS[0]}" \
  --set ops_capability_role="${CAPABILITY_ROLES[1]}" \
  --set ops_browser_login="${BROWSER_LOGINS[1]}" \
  --set ops_browser_password="$OPS_PASSWORD" \
  --set ops_stale_admin_role="${STALE_ADMIN_ROLES[1]}" \
  --set ops_stale_dependent_role="${STALE_DEPENDENT_ROLES[1]}" \
  --set ops_unexpected_login_group="${UNEXPECTED_LOGIN_GROUPS[1]}" \
  --set platform_database="${DATABASES[0]}" \
  --set ops_database="${DATABASES[1]}" \
  --set fixture_script_path="$FIXTURE_SQL" \
  --file="$INIT_SQL" >/dev/null

DATABASE_EXPLORER_TEST_ROOT="$TEMP_ROOT" \
DATABASE_EXPLORER_TEST_RUN_SUFFIX="$RUN_SUFFIX" \
DATABASE_EXPLORER_TEST_PLATFORM_DATABASE="${DATABASES[0]}" \
DATABASE_EXPLORER_TEST_OPS_DATABASE="${DATABASES[1]}" \
DATABASE_EXPLORER_TEST_SCHEMA_OWNER_ROLE="$SCHEMA_OWNER_ROLE" \
DATABASE_EXPLORER_TEST_CREATOR_ROLE="$CREATOR_ROLE" \
DATABASE_EXPLORER_TEST_PLATFORM_CAPABILITY_ROLE="${CAPABILITY_ROLES[0]}" \
DATABASE_EXPLORER_TEST_PLATFORM_BROWSER_LOGIN="${BROWSER_LOGINS[0]}" \
DATABASE_EXPLORER_TEST_PLATFORM_BROWSER_PASSWORD="$PLATFORM_PASSWORD" \
DATABASE_EXPLORER_TEST_PLATFORM_STALE_ADMIN_ROLE="${STALE_ADMIN_ROLES[0]}" \
DATABASE_EXPLORER_TEST_PLATFORM_STALE_DEPENDENT_ROLE="${STALE_DEPENDENT_ROLES[0]}" \
DATABASE_EXPLORER_TEST_PLATFORM_UNEXPECTED_LOGIN_GROUP="${UNEXPECTED_LOGIN_GROUPS[0]}" \
DATABASE_EXPLORER_TEST_OPS_CAPABILITY_ROLE="${CAPABILITY_ROLES[1]}" \
DATABASE_EXPLORER_TEST_OPS_BROWSER_LOGIN="${BROWSER_LOGINS[1]}" \
DATABASE_EXPLORER_TEST_OPS_BROWSER_PASSWORD="$OPS_PASSWORD" \
DATABASE_EXPLORER_TEST_OPS_STALE_ADMIN_ROLE="${STALE_ADMIN_ROLES[1]}" \
DATABASE_EXPLORER_TEST_OPS_STALE_DEPENDENT_ROLE="${STALE_DEPENDENT_ROLES[1]}" \
DATABASE_EXPLORER_TEST_OPS_UNEXPECTED_LOGIN_GROUP="${UNEXPECTED_LOGIN_GROUPS[1]}" \
node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.DATABASE_EXPLORER_TEST_ROOT;
const suffix = process.env.DATABASE_EXPLORER_TEST_RUN_SUFFIX;
const readSecret = (name) => readFileSync(join(root, 'secrets', name), 'utf8').trim();
const targets = [
  {
    targetId: 'edutrack_production',
    databaseName: process.env.DATABASE_EXPLORER_TEST_PLATFORM_DATABASE,
    login: process.env.DATABASE_EXPLORER_TEST_PLATFORM_BROWSER_LOGIN,
    capabilityRole: process.env.DATABASE_EXPLORER_TEST_PLATFORM_CAPABILITY_ROLE,
    browserPassword: process.env.DATABASE_EXPLORER_TEST_PLATFORM_BROWSER_PASSWORD,
    marker: 'edutrack_production',
    staleAdminRole: process.env.DATABASE_EXPLORER_TEST_PLATFORM_STALE_ADMIN_ROLE,
    staleDependentRole: process.env.DATABASE_EXPLORER_TEST_PLATFORM_STALE_DEPENDENT_ROLE,
    unexpectedLoginGroup: process.env.DATABASE_EXPLORER_TEST_PLATFORM_UNEXPECTED_LOGIN_GROUP
  },
  {
    targetId: 'ops',
    databaseName: process.env.DATABASE_EXPLORER_TEST_OPS_DATABASE,
    login: process.env.DATABASE_EXPLORER_TEST_OPS_BROWSER_LOGIN,
    capabilityRole: process.env.DATABASE_EXPLORER_TEST_OPS_CAPABILITY_ROLE,
    browserPassword: process.env.DATABASE_EXPLORER_TEST_OPS_BROWSER_PASSWORD,
    marker: 'ops',
    staleAdminRole: process.env.DATABASE_EXPLORER_TEST_OPS_STALE_ADMIN_ROLE,
    staleDependentRole: process.env.DATABASE_EXPLORER_TEST_OPS_STALE_DEPENDENT_ROLE,
    unexpectedLoginGroup: process.env.DATABASE_EXPLORER_TEST_OPS_UNEXPECTED_LOGIN_GROUP
  }
];
const connectionUrl = (database, user = 'deploy', password) => {
  const url = new URL(`postgresql://${user}@127.0.0.1:56471/${database}`);
  if (password) url.password = password;
  return url;
};
const targetConfigs = Object.fromEntries(targets.map((target) => {
  const browserUrl = connectionUrl(target.databaseName, target.login, target.browserPassword);
  browserUrl.searchParams.set('sslmode', 'verify-full');
  const adminUrl = connectionUrl(target.databaseName);
  adminUrl.searchParams.set('sslmode', 'disable');
  return [target.targetId, {
    ...target,
    host: '127.0.0.1',
    port: 56471,
    browserUrl: browserUrl.toString(),
    adminUrl: adminUrl.toString()
  }];
}));
const controlUrl = connectionUrl('postgres');
controlUrl.searchParams.set('sslmode', 'disable');
const config = {
  runtime: 'shared-test-cluster',
  tempRoot: root,
  runSuffix: suffix,
  controlUrl: controlUrl.toString(),
  hmacSecret: readSecret('worker-hmac'),
  cursorKey: readSecret('cursor-key'),
  schemaOwnerRole: process.env.DATABASE_EXPLORER_TEST_SCHEMA_OWNER_ROLE,
  creatorRole: process.env.DATABASE_EXPLORER_TEST_CREATOR_ROLE,
  fixtureSchema: 'public',
  fixtureRelation: 'explorer_rows',
  safeColumn: 'safe_value',
  blockedColumn: 'blocked_token',
  targets: targetConfigs
};
writeFileSync(join(root, 'database-explorer-postgres.json'), `${JSON.stringify(config)}\n`, {
  mode: 0o600,
  flag: 'wx'
});
NODE

CONFIG_FILE="$TEMP_ROOT/database-explorer-postgres.json"
[ "$(stat -c '%a' "$CONFIG_FILE")" = 600 ] || fail 'fixture config file must have mode 0600'

VITEST_ARGS=()
if [ -n "${DATABASE_EXPLORER_TEST_NAME_PATTERN:-}" ]; then
  VITEST_ARGS+=(--testNamePattern "$DATABASE_EXPLORER_TEST_NAME_PATTERN")
fi

DATABASE_EXPLORER_TEST_CONFIG="$CONFIG_FILE" \
  npm exec -- vitest run --config "$REPOSITORY_ROOT/vitest.database-explorer.integration.config.ts" --reporter=verbose "$@" "${VITEST_ARGS[@]}"
