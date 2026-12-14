#!/usr/bin/env bash
set -Eeuo pipefail

HOST=''
BASELINE=''
RECORD_BASELINE=false
ALLOWED_ORIGINS=''
ALLOWED_ORIGINS_SET=false
API_ENV_FILE=''
API_ENV_FILE_SET=false
while (($#)); do
  case $1 in
    --host)
      (($# >= 2)) || { echo '--host requires a value' >&2; exit 2; }
      HOST=$2
      shift 2
      ;;
    --baseline)
      (($# >= 2)) || { echo '--baseline requires a value' >&2; exit 2; }
      BASELINE=$2
      shift 2
      ;;
    --allowed-origins)
      (($# >= 2)) || { echo '--allowed-origins requires a value' >&2; exit 2; }
      ALLOWED_ORIGINS=$2
      ALLOWED_ORIGINS_SET=true
      shift 2
      ;;
    --api-env-file)
      (($# >= 2)) || { echo '--api-env-file requires a value' >&2; exit 2; }
      API_ENV_FILE=$2
      API_ENV_FILE_SET=true
      shift 2
      ;;
    --record-baseline)
      RECORD_BASELINE=true
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

[[ ${HOST} == vps.thienuy.edu.vn ]] || { echo 'host must be vps.thienuy.edu.vn' >&2; exit 2; }
[[ ${BASELINE} == /* ]] || { echo '--baseline must be an absolute path' >&2; exit 2; }
[[ -d $(dirname -- "${BASELINE}") ]] || { echo 'baseline parent directory does not exist' >&2; exit 2; }
if [[ ${RECORD_BASELINE} == true && -e ${BASELINE} ]]; then
  echo 'baseline already exists; refusing to replace recorded evidence' >&2
  exit 2
fi
if [[ ${RECORD_BASELINE} != true && ! -f ${BASELINE} ]]; then
  echo 'baseline file is required; record it before the ingress cutover' >&2
  exit 2
fi

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ops-ingress-smoke.XXXXXXXX")
BODY_FILE=${TMP_ROOT}/body
HEADERS_FILE=${TMP_ROOT}/headers
LARGE_BODY=${TMP_ROOT}/release-26m.bin
trap 'rm -rf -- "${TMP_ROOT}"' EXIT

fail() {
  echo "ops-ingress-smoke: $1" >&2
  exit 1
}

request() {
  local method=$1
  local path=$2
  shift 2
  local status
  : >"${BODY_FILE}"
  : >"${HEADERS_FILE}"
  status=$(curl --disable --silent --show-error --max-time 30 --request "${method}" \
    --output "${BODY_FILE}" --dump-header "${HEADERS_FILE}" --write-out '%{http_code}' \
    "$@" "https://${HOST}${path}") || fail "curl failed for ${method} ${path}"
  [[ ${status} =~ ^[0-9]{3}$ ]] || fail "invalid HTTP status for ${method} ${path}"
  LAST_STATUS=${status}
}

status_is_2xx() {
  [[ ${1} =~ ^2[0-9]{2}$ ]]
}

declare -A NEIGHBOR_STATUS=()
probe_neighbor() {
  local name=$1
  local method=$2
  local path=$3
  request "${method}" "${path}"
  NEIGHBOR_STATUS[${name}]=${LAST_STATUS}
}

probe_neighbor get_root GET /
probe_neighbor get_health GET /api/v1/health
probe_neighbor realtime_config GET /api/v2/realtime/config
probe_neighbor zalo_zns_unsigned POST /api/v1/zalo/webhook \
  --header 'Content-Type: application/json' --data-binary '{}'
probe_neighbor missing_receipt GET /receipt/__smoke_nonexistent__
probe_neighbor payos_status GET /api/v1/payments/payos/status
probe_neighbor staff_session GET /api/v1/auth/session

status_is_2xx "${NEIGHBOR_STATUS[get_root]}" || fail 'GET / is not 2xx'
status_is_2xx "${NEIGHBOR_STATUS[get_health]}" || fail 'GET /api/v1/health is not 2xx'
[[ ! ${NEIGHBOR_STATUS[missing_receipt]} =~ ^5[0-9]{2}$ ]] || fail 'nonexistent receipt returned 5xx'
[[ ${NEIGHBOR_STATUS[payos_status]} == 401 ]] || fail 'unauthenticated PayOS status probe did not return 401'
[[ ${NEIGHBOR_STATUS[staff_session]} == 401 ]] || fail 'unauthenticated staff session probe did not return 401'

if [[ ${RECORD_BASELINE} == true ]]; then
  {
    printf '{"schemaVersion":2,"host":"%s","checks":{' "${HOST}"
    first=true
    for name in get_root get_health realtime_config zalo_zns_unsigned missing_receipt payos_status staff_session; do
      [[ ${first} == true ]] || printf ','
      printf '"%s":{"status":%s}' "${name}" "${NEIGHBOR_STATUS[${name}]}"
      first=false
    done
    printf '}}\n'
  } >"${BASELINE}.tmp.$$"
  chmod 0644 -- "${BASELINE}.tmp.$$"
  mv -- "${BASELINE}.tmp.$$" "${BASELINE}"
  echo "recorded neighboring-route baseline: ${BASELINE}"
  exit 0
fi

EXPECTED_STATUS_FILE=${TMP_ROOT}/baseline.tsv
node - "${BASELINE}" "${HOST}" >"${EXPECTED_STATUS_FILE}" <<'NODE'
const fs = require('node:fs');
const [path, host] = process.argv.slice(2);
let value;
try {
  value = JSON.parse(fs.readFileSync(path, 'utf8'));
} catch {
  console.error('baseline JSON is invalid');
  process.exit(2);
}
const names = ['get_root', 'get_health', 'realtime_config', 'zalo_zns_unsigned', 'missing_receipt', 'payos_status', 'staff_session'];
if (value?.schemaVersion !== 2 || value.host !== host || !value.checks || names.some((name) => !Number.isInteger(value.checks[name]?.status))) {
  console.error('baseline schema or host does not match');
  process.exit(2);
}
for (const name of names) console.log(`${name}\t${value.checks[name].status}`);
NODE

while IFS=$'\t' read -r name expected; do
  [[ -n ${name} ]] || continue
  [[ ${NEIGHBOR_STATUS[${name}]:-} == "${expected}" ]] ||
    fail "neighboring route ${name} changed from baseline ${expected} to ${NEIGHBOR_STATUS[${name}]:-missing}"
done <"${EXPECTED_STATUS_FILE}"

request POST /api/v1/ingest/server \
  --header 'Content-Type: application/json' --data-binary '{}'
[[ ${LAST_STATUS} == 401 ]] || fail "unsigned server ingest returned ${LAST_STATUS}, expected 401"
node - "${BODY_FILE}" <<'NODE' || fail 'unsigned ingest response did not match the Ops JSON contract'
const fs = require('node:fs');
let value;
try { value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch { process.exit(1); }
if (value?.accepted !== false || typeof value.code !== 'string' || !value.code) process.exit(1);
NODE

# Staff and result portals share https://vps.thienuy.edu.vn; https://tracuu.thienuy.edu.vn was
# retired on 2026-12-14 11:37 (SEC-02b-ops, user decisions D1/D1b) and must not receive ACAO.
RESOLVED_ORIGINS=$(
  node - \
    "${ALLOWED_ORIGINS_SET}" \
    "${ALLOWED_ORIGINS}" \
    "${API_ENV_FILE_SET}" \
    "${API_ENV_FILE}" \
    "${OPS_BROWSER_CORS_ORIGINS:-}" \
    "${OPS_API_ENV_FILE:-}" <<'NODE'
const fs = require('node:fs');

const [
  cliOriginsSet,
  cliOriginsValue,
  cliEnvFileSet,
  cliEnvFileValue,
  envOriginsValue,
  envFileValue,
] = process.argv.slice(2);

function readCorsOriginsFromEnvFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    console.error(`ops-ingress-smoke: unable to read ${filePath}: ${error.message}`);
    process.exit(2);
  }
  let found = null;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?OPS_BROWSER_CORS_ORIGINS\s*=\s*(.*)$/u);
    if (!match) continue;
    let value = match[1].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s+#/u);
      if (commentIndex >= 0) value = value.slice(0, commentIndex).trim();
    }
    found = value;
  }
  if (!found || !found.trim()) {
    console.error(`ops-ingress-smoke: OPS_BROWSER_CORS_ORIGINS missing in ${filePath}`);
    process.exit(2);
  }
  return found.trim();
}

let rawOrigins = null;
if (cliOriginsSet === 'true') {
  rawOrigins = cliOriginsValue;
} else if (cliEnvFileSet === 'true') {
  if (!cliEnvFileValue.trim()) {
    console.error('ops-ingress-smoke: --api-env-file must not be empty');
    process.exit(2);
  }
  rawOrigins = readCorsOriginsFromEnvFile(cliEnvFileValue.trim());
} else if (envOriginsValue.trim()) {
  rawOrigins = envOriginsValue.trim();
} else if (envFileValue.trim()) {
  rawOrigins = readCorsOriginsFromEnvFile(envFileValue.trim());
} else {
  console.error(
    'ops-ingress-smoke: missing CORS allowlist; pass --allowed-origins, --api-env-file, OPS_BROWSER_CORS_ORIGINS, or OPS_API_ENV_FILE'
  );
  process.exit(2);
}

if (!rawOrigins || !rawOrigins.trim()) {
  console.error('ops-ingress-smoke: unable to resolve OPS_BROWSER_CORS_ORIGINS');
  process.exit(2);
}

const origins = rawOrigins.split(',').map((origin) => origin.trim());
if (origins.length === 0 || origins.some((origin) => !origin)) {
  console.error('ops-ingress-smoke: OPS_BROWSER_CORS_ORIGINS must contain one or more origins');
  process.exit(2);
}

const retiredOrigins = new Set(['https://tracuu.thienuy.edu.vn']);
const uniqueOrigins = new Set();
for (const origin of origins) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    console.error(`ops-ingress-smoke: invalid CORS origin ${origin}`);
    process.exit(2);
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== origin || uniqueOrigins.has(origin)) {
    console.error(`ops-ingress-smoke: CORS origins must be unique HTTPS origins (${origin})`);
    process.exit(2);
  }
  if (retiredOrigins.has(origin)) {
    console.error(`ops-ingress-smoke: retired origin ${origin} must not be in OPS_BROWSER_CORS_ORIGINS`);
    process.exit(2);
  }
  uniqueOrigins.add(origin);
}

for (const origin of uniqueOrigins) {
  console.log(origin);
}
NODE
) || fail 'failed to resolve allowed browser CORS origins'

ALLOWED_ORIGINS_LIST=()
while IFS= read -r origin; do
  [[ -n ${origin} ]] && ALLOWED_ORIGINS_LIST+=("${origin}")
done <<< "${RESOLVED_ORIGINS}"

((${#ALLOWED_ORIGINS_LIST[@]} > 0)) || fail 'no allowed browser CORS origins resolved'

for origin in "${ALLOWED_ORIGINS_LIST[@]}"; do
  request OPTIONS /api/v1/ingest/browser \
    --header "Origin: ${origin}" \
    --header 'Access-Control-Request-Method: POST' \
    --header 'Access-Control-Request-Headers: content-type,x-ops-key-id,x-ops-timestamp,x-ops-nonce,x-ops-signature'
  status_is_2xx "${LAST_STATUS}" || fail "browser preflight failed for ${origin} (status ${LAST_STATUS})"
  allowed_origin=$(awk 'tolower($1) == "access-control-allow-origin:" { sub(/^[^:]*:[[:space:]]*/, ""); gsub(/[[:space:]\r]/, ""); print }' "${HEADERS_FILE}")
  [[ ${allowed_origin} == "${origin}" ]] || fail "browser preflight ACAO mismatch for ${origin}"
done

for blocked_origin in \
  https://tracuu.thienuy.edu.vn \
  https://evil.example; do
  request OPTIONS /api/v1/ingest/browser \
    --header "Origin: ${blocked_origin}" \
    --header 'Access-Control-Request-Method: POST' \
    --header 'Access-Control-Request-Headers: content-type'
  [[ ${LAST_STATUS} =~ ^(2[0-9]{2}|403)$ ]] || fail "blocked-origin browser preflight returned unexpected status ${LAST_STATUS} for ${blocked_origin}"
  if awk 'tolower($1) == "access-control-allow-origin:" { found = 1 } END { exit found ? 0 : 1 }' "${HEADERS_FILE}"; then
    fail "blocked origin ${blocked_origin} received Access-Control-Allow-Origin"
  fi
done

truncate -s 27262976 "${LARGE_BODY}"
request POST /api/v1/releases --header 'Content-Type: application/octet-stream' --data-binary "@${LARGE_BODY}"
[[ ${LAST_STATUS} == 413 ]] || fail "26 MB release upload returned ${LAST_STATUS}, expected 413"

echo 'ops-ingress-smoke: PASS'
