#!/usr/bin/env bash
set -Eeuo pipefail

PHASE=''
EXPECT_FREEZE=''
BASELINE='/var/lib/edutrack-ops/smoke/ingress-baseline.json'
VPS_IP=''
MAX_OVERVIEW_AGE=300
ALLOWED_ORIGINS=''
ALLOWED_ORIGINS_SET=false
API_ENV_FILE=''
API_ENV_FILE_SET=false
DEFAULT_API_ENV_FILE='/etc/edutrack-ops/api.env'

while (($#)); do
  case $1 in
    --phase)
      (($# >= 2)) || { echo '--phase requires a value' >&2; exit 2; }
      PHASE=$2
      shift 2
      ;;
    --expect-freeze)
      (($# >= 2)) || { echo '--expect-freeze requires a value' >&2; exit 2; }
      EXPECT_FREEZE=$2
      shift 2
      ;;
    --baseline)
      (($# >= 2)) || { echo '--baseline requires a value' >&2; exit 2; }
      BASELINE=$2
      shift 2
      ;;
    --vps-ip)
      (($# >= 2)) || { echo '--vps-ip requires a value' >&2; exit 2; }
      VPS_IP=$2
      shift 2
      ;;
    --max-overview-age)
      (($# >= 2)) || { echo '--max-overview-age requires a value' >&2; exit 2; }
      MAX_OVERVIEW_AGE=$2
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
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

[[ ${PHASE} == vhost-off || ${PHASE} == final ]] || {
  echo '--phase must be vhost-off or final' >&2
  exit 2
}
[[ ${EXPECT_FREEZE} == on || ${EXPECT_FREEZE} == off ]] || {
  echo '--expect-freeze must be on or off' >&2
  exit 2
}
[[ ${BASELINE} == /* ]] || {
  echo '--baseline must be an absolute path' >&2
  exit 2
}
[[ ${MAX_OVERVIEW_AGE} =~ ^[1-9][0-9]*$ ]] || {
  echo '--max-overview-age must be a positive integer' >&2
  exit 2
}

SCRIPT_DIR="$(unset CDPATH; cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly INGRESS_SMOKE="${SCRIPT_DIR}/ops-ingress-smoke.sh"
[[ -x ${INGRESS_SMOKE} ]] || {
  echo "missing executable sibling script: ${INGRESS_SMOKE}" >&2
  exit 1
}

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/post-retirement-smoke.XXXXXXXX")
BODY_FILE=${TMP_ROOT}/body
HEADERS_FILE=${TMP_ROOT}/headers
NGINX_OUT=${TMP_ROOT}/nginx-T.conf
NGINX_ERR=${TMP_ROOT}/nginx-T.err
DIG_OUT=${TMP_ROOT}/dig.out
STATUS_OUT=${TMP_ROOT}/status.out
SS_OUT=${TMP_ROOT}/ss.out
trap 'rm -rf -- "${TMP_ROOT}"' EXIT

fail() {
  echo "post-retirement-smoke: $1" >&2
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
    "$@" "https://vps.thienuy.edu.vn${path}") || fail "curl failed for ${method} ${path}"
  [[ ${status} =~ ^[0-9]{3}$ ]] || fail "invalid HTTP status for ${method} ${path}"
  LAST_STATUS=${status}
}

# 1. DNS check (final phase only)
if [[ ${PHASE} == final ]]; then
  ns_raw=$(dig +short NS thienuy.edu.vn) || fail 'DNS_CHECK_INCONCLUSIVE: dig NS thienuy.edu.vn failed'
  mapfile -t NS_SERVERS < <(printf '%s\n' "${ns_raw}" | awk 'NF && $1 !~ /^;/ { print $1 }')
  ((${#NS_SERVERS[@]} > 0)) || fail 'DNS_CHECK_INCONCLUSIVE: no authoritative NS returned for thienuy.edu.vn'

  for ns in "${NS_SERVERS[@]}"; do
    for qtype in A AAAA; do
      if ! dig +noall +comments +answer "${qtype}" man.thienuy.edu.vn "@${ns}" >"${DIG_OUT}"; then
        fail "DNS_CHECK_INCONCLUSIVE: dig ${qtype} @${ns} failed"
      fi
      node - "${DIG_OUT}" "${qtype}" "${ns}" <<'NODE' || exit 1
const fs = require('node:fs');
const [file, qtype, ns] = process.argv.slice(2);
const text = fs.readFileSync(file, 'utf8');
const statusMatch = text.match(/\bstatus:\s*([A-Z]+)/);
if (!statusMatch) {
  console.error(`post-retirement-smoke: DNS_CHECK_INCONCLUSIVE: missing status for ${qtype} @${ns}`);
  process.exit(1);
}
const status = statusMatch[1];
const answerCountMatch = text.match(/\bANSWER:\s*(\d+)/);
const answerCount = answerCountMatch ? Number(answerCountMatch[1]) : null;
const answerLines = text
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith(';'));

if (status === 'NXDOMAIN') {
  if (answerLines.length > 0 || (answerCount !== null && answerCount > 0)) {
    console.error(`post-retirement-smoke: man.thienuy.edu.vn returned answer lines under NXDOMAIN for ${qtype} @${ns}`);
    process.exit(1);
  }
  process.exit(0);
}
if (status === 'NOERROR') {
  if (answerLines.length > 0 || (answerCount !== null && answerCount > 0)) {
    console.error(`post-retirement-smoke: man.thienuy.edu.vn still resolves ${qtype} at ${ns}`);
    process.exit(1);
  }
  process.exit(0);
}
console.error(`post-retirement-smoke: DNS_CHECK_INCONCLUSIVE: ${qtype} @${ns} returned status ${status}`);
process.exit(1);
NODE
    done
  done
fi

# 2. Forced-IP checks against man.thienuy.edu.vn on 443 and 80
if [[ -z ${VPS_IP} ]]; then
  vps_raw=$(dig +short A vps.thienuy.edu.vn) || fail 'VPS_IP_UNRESOLVED: dig A vps.thienuy.edu.vn failed'
  VPS_IP=$(printf '%s\n' "${vps_raw}" | awk '/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print; exit }')
  [[ -n ${VPS_IP} ]] || fail 'VPS_IP_UNRESOLVED: no IPv4 returned for vps.thienuy.edu.vn'
fi

probe_forced_man() {
  local port=$1
  local scheme=$2
  local status rc
  : >"${BODY_FILE}"
  set +e
  status=$(curl --disable -sk --max-time 30 \
    --resolve "man.thienuy.edu.vn:${port}:${VPS_IP}" \
    --output "${BODY_FILE}" --write-out '%{http_code}' \
    "${scheme}://man.thienuy.edu.vn/api/v1/auth/session")
  rc=$?
  set -e

  if ((rc == 0)); then
    [[ ${status} =~ ^[0-9]{3}$ ]] || fail "forced-IP port ${port} returned invalid HTTP status: ${status}"
    [[ ! ${status} =~ ^[23][0-9]{2}$ ]] || fail "forced-IP request to man.thienuy.edu.vn:${port} returned ${status}"
  elif ((rc == 35 || rc == 52 || rc == 56 || rc == 92)); then
    [[ -z ${status} || ${status} == 000 ]] || fail "forced-IP port ${port} closed with unexpected status ${status}"
  else
    fail "forced-IP request to man.thienuy.edu.vn:${port} failed with curl exit ${rc}"
  fi

  node - "${BODY_FILE}" "${port}" <<'NODE' || exit 1
const fs = require('node:fs');
const [file, port] = process.argv.slice(2);
const body = fs.readFileSync(file, 'utf8');
if (/(?:edutrack[-_ ]ops|ops[-_ ]web|ops[-_ ]console|AUTH_DENIED|SESSION_REQUIRED|SESSION_INACTIVE|ops_user|ops_session|Authentication required)/i.test(body)) {
  console.error(`post-retirement-smoke: forced-IP man.thienuy.edu.vn:${port} body contains Ops indicator`);
  process.exit(1);
}
NODE
}

probe_forced_man 443 https
probe_forced_man 80 http

# 3. Effective nginx configuration check
if ! nginx -T >"${NGINX_OUT}" 2>"${NGINX_ERR}"; then
  fail 'nginx -T failed'
fi

node - "${NGINX_OUT}" <<'NODE' || exit 1
const fs = require('node:fs');
const text = fs.readFileSync(process.argv[2], 'utf8');

const REQUIRED_TOTP_PATHS = new Set([
  '/ops-auth/v1/totp/status',
  '/ops-auth/v1/step-up',
  '/ops-auth/v1/totp/rotate'
]);

function tokenize(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ';') {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          val += input[i + 1];
          i += 2;
        } else {
          val += input[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ type: 'word', value: val });
      continue;
    }
    let word = '';
    while (i < input.length && !/[\s{};#]/.test(input[i])) {
      word += input[i];
      i += 1;
    }
    tokens.push({ type: 'word', value: word });
  }
  return tokens;
}

const tokens = tokenize(text);
const stack = [];
let current = [];
const seenTotp = new Set();

function checkDirective(words, contextStack) {
  if (words.length === 0) return;
  const name = words[0];
  const joined = words.join(' ');
  if (/:3100(?:\b|\/|$)/.test(joined)) {
    throw new Error(`NGINX_LEGACY_3100_PRESENT: ${joined}`);
  }
  if (name === 'server_name' && words.slice(1).includes('man.thienuy.edu.vn')) {
    throw new Error('NGINX_MAN_VHOST_PRESENT');
  }
  if (name === 'server' && contextStack.some((b) => b.name === 'upstream')) {
    if (words.slice(1).some((w) => /:3103(?:\b|\/|$)/.test(w))) {
      throw new Error(`NGINX_3103_IN_UPSTREAM: ${joined}`);
    }
  }
  if (name === 'proxy_pass') {
    const target = words[1] || '';
    if (/:3103(?:\b|\/|$)/.test(target)) {
      const top = contextStack.at(-1);
      const isExactTotp =
        top &&
        top.name === 'location' &&
        top.args.length === 2 &&
        top.args[0] === '=' &&
        REQUIRED_TOTP_PATHS.has(top.args[1]);
      if (!isExactTotp) {
        throw new Error(`NGINX_3103_OUTSIDE_EXACT_TOTP: ${joined}`);
      }
      if (!/^http:\/\/127\.0\.0\.1:3103\/?$/.test(target)) {
        throw new Error(`NGINX_3103_UNEXPECTED_TARGET: ${target}`);
      }
      seenTotp.add(top.args[1]);
    }
  }
}

try {
  for (const token of tokens) {
    if (token.type === 'word') {
      current.push(token.value);
    } else if (token.value === ';') {
      checkDirective(current, stack);
      current = [];
    } else if (token.value === '{') {
      const blockName = current[0] || '';
      const blockArgs = current.slice(1);
      stack.push({ name: blockName, args: blockArgs });
      current = [];
    } else if (token.value === '}') {
      if (current.length > 0) {
        checkDirective(current, stack);
        current = [];
      }
      stack.pop();
    }
  }
  for (const required of REQUIRED_TOTP_PATHS) {
    if (!seenTotp.has(required)) {
      throw new Error(`NGINX_TOTP_LOCATION_MISSING: ${required}`);
    }
  }
} catch (error) {
  console.error(`post-retirement-smoke: ${error.message}`);
  process.exit(1);
}
NODE

# 4. /broker/v1/flags must NOT return broker JSON
request GET /broker/v1/flags
[[ ! ${LAST_STATUS} =~ ^5[0-9]{2}$ ]] || fail "/broker/v1/flags returned ${LAST_STATUS}"
node - "${BODY_FILE}" <<'NODE' || fail '/broker/v1/flags returned broker JSON'
const fs = require('node:fs');
const body = fs.readFileSync(process.argv[2], 'utf8');
if (/"flags"\s*:/.test(body)) process.exit(1);
try {
  const parsed = JSON.parse(body);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if ('flags' in parsed) process.exit(1);
    if (typeof parsed.code === 'string' && typeof parsed.safeMessage === 'string' && typeof parsed.requestId === 'string') {
      process.exit(1);
    }
  }
} catch {
  // Non-JSON (e.g. SPA HTML or plain 404) is expected.
}
NODE

# 5. All three exact TOTP routes must return 401 broker JSON when unauthenticated
probe_totp() {
  local method=$1
  local path=$2
  shift 2
  request "${method}" "${path}" "$@"
  [[ ${LAST_STATUS} == 401 ]] || fail "TOTP probe ${method} ${path} returned ${LAST_STATUS}, expected 401"
  node - "${BODY_FILE}" "${method}" "${path}" <<'NODE' || exit 1
const fs = require('node:fs');
const [file, method, path] = process.argv.slice(2);
let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  console.error(`post-retirement-smoke: TOTP probe ${method} ${path} did not return JSON`);
  process.exit(1);
}
const allowedCodes = new Set(['SESSION_REQUIRED', 'SESSION_INACTIVE']);
if (
  !parsed ||
  typeof parsed !== 'object' ||
  Array.isArray(parsed) ||
  !allowedCodes.has(parsed.code) ||
  typeof parsed.safeMessage !== 'string' ||
  parsed.safeMessage.length === 0 ||
  typeof parsed.requestId !== 'string' ||
  parsed.requestId.length === 0
) {
  console.error(`post-retirement-smoke: TOTP probe ${method} ${path} returned unexpected JSON shape`);
  process.exit(1);
}
NODE
}

probe_totp GET /ops-auth/v1/totp/status
probe_totp POST /ops-auth/v1/step-up \
  --header 'Content-Type: application/json' \
  --header 'Origin: https://vps.thienuy.edu.vn' \
  --header 'Sec-Fetch-Site: same-origin' \
  --data-binary '{"phase":"begin"}'
probe_totp POST /ops-auth/v1/totp/rotate \
  --header 'Content-Type: application/json' \
  --header 'Origin: https://vps.thienuy.edu.vn' \
  --header 'Sec-Fetch-Site: same-origin' \
  --data-binary '{"code":"000000"}'

# 6. Sibling OM-52 VPS ingress smoke + webhook route check
INGRESS_SMOKE_ARGS=(--host vps.thienuy.edu.vn --baseline "${BASELINE}")
trimmed_cors_env=${OPS_BROWSER_CORS_ORIGINS:-}
trimmed_api_env=${OPS_API_ENV_FILE:-}
if [[ ${ALLOWED_ORIGINS_SET} == true ]]; then
  INGRESS_SMOKE_ARGS+=(--allowed-origins "${ALLOWED_ORIGINS}")
elif [[ ${API_ENV_FILE_SET} == true ]]; then
  INGRESS_SMOKE_ARGS+=(--api-env-file "${API_ENV_FILE}")
elif [[ -n ${trimmed_cors_env//[[:space:]]/} ]]; then
  INGRESS_SMOKE_ARGS+=(--allowed-origins "${OPS_BROWSER_CORS_ORIGINS}")
elif [[ -n ${trimmed_api_env//[[:space:]]/} ]]; then
  INGRESS_SMOKE_ARGS+=(--api-env-file "${OPS_API_ENV_FILE}")
else
  INGRESS_SMOKE_ARGS+=(--api-env-file "${DEFAULT_API_ENV_FILE}")
fi
"${INGRESS_SMOKE}" "${INGRESS_SMOKE_ARGS[@]}"

request POST /ops-hooks/zalo-bot \
  --header 'Content-Type: application/json' --data-binary '{}'
[[ ${LAST_STATUS} == 403 ]] || fail "unsigned /ops-hooks/zalo-bot returned ${LAST_STATUS}, expected 403"
node - "${BODY_FILE}" <<'NODE' || fail 'unsigned /ops-hooks/zalo-bot response did not match Ops webhook contract'
const fs = require('node:fs');
let parsed;
try { parsed = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch { process.exit(1); }
if (parsed?.error !== 'forbidden') process.exit(1);
NODE

# 7. Ops systemd units, CLI status, live freeze state, and listener check
for unit in \
  edutrack-ops-api.service \
  edutrack-ops-web.service \
  edutrack-ops-collector.service \
  edutrack-ops-processor.service \
  edutrack-ops-notifier.service \
  edutrack-ops-sql-worker.service \
  edutrack-ops-alert-verifier.socket \
  edutrack-ops-retention.timer \
  edutrack-ops-u6-retention.timer \
  edutrack-ops-audit-checkpoint-upload.path \
  ops-config-agent.service; do
  unit_state=$(systemctl is-active "${unit}" 2>/dev/null || true)
  [[ ${unit_state} == active ]] || fail "systemd unit ${unit} is not active (${unit_state:-unknown})"
done

if ! edutrack-ops status >"${STATUS_OUT}"; then
  fail 'edutrack-ops status exited non-zero'
fi

node - "${STATUS_OUT}" "${MAX_OVERVIEW_AGE}" <<'NODE' || exit 1
const fs = require('node:fs');
const [file, maxAgeRaw] = process.argv.slice(2);
const maxAgeMs = Number(maxAgeRaw) * 1000;
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
if (lines.some((line) => line.startsWith('degraded:'))) {
  console.error('post-retirement-smoke: edutrack-ops status reported degraded state');
  process.exit(1);
}
const overviewLine = lines.find((line) => line.startsWith('overview observed '));
if (!overviewLine) {
  console.error('post-retirement-smoke: edutrack-ops status missing overview observed line');
  process.exit(1);
}
const observedAt = Date.parse(overviewLine.slice('overview observed '.length).trim());
if (!Number.isFinite(observedAt)) {
  console.error('post-retirement-smoke: edutrack-ops status overview timestamp invalid');
  process.exit(1);
}
const ageMs = Date.now() - observedAt;
if (ageMs > maxAgeMs || ageMs < -60_000) {
  console.error(`post-retirement-smoke: edutrack-ops status overview timestamp stale (${Math.round(ageMs / 1000)}s)`);
  process.exit(1);
}
const notifierLine = lines.find((line) => line.startsWith('notifier dispatch '));
if (!notifierLine) {
  console.error('post-retirement-smoke: edutrack-ops status missing notifier dispatch line');
  process.exit(1);
}
const notifierMatch =
  /^notifier dispatch (\S+) cycle_ms (\S+) checked (\S+) owner (\S+) sender (\S+)$/.exec(notifierLine);
if (!notifierMatch) {
  console.error('post-retirement-smoke: edutrack-ops status notifier dispatch line malformed');
  process.exit(1);
}
const [, dispatchRaw, cycleRaw, checkedRaw, owner, sender] = notifierMatch;
if (sender !== 'on') {
  console.error(
    sender === 'off'
      ? 'post-retirement-smoke: edutrack-ops status alert sender is disabled'
      : `post-retirement-smoke: edutrack-ops status alert sender is not enabled (${sender})`
  );
  process.exit(1);
}
if (owner !== 'ops_notifier') {
  console.error(`post-retirement-smoke: edutrack-ops status unexpected notifier owner (${owner})`);
  process.exit(1);
}
if (!/^[1-9][0-9]*$/.test(cycleRaw)) {
  console.error(`post-retirement-smoke: edutrack-ops status invalid notifier cycle_ms (${cycleRaw})`);
  process.exit(1);
}
const cycleMs = Number(cycleRaw);
if (dispatchRaw === 'none') {
  console.error('post-retirement-smoke: edutrack-ops status notifier dispatch missing');
  process.exit(1);
}
const dispatchedAt = Date.parse(dispatchRaw);
if (!Number.isFinite(dispatchedAt)) {
  console.error('post-retirement-smoke: edutrack-ops status notifier dispatch timestamp invalid');
  process.exit(1);
}
const checkedAt = Date.parse(checkedRaw);
if (!Number.isFinite(checkedAt)) {
  console.error('post-retirement-smoke: edutrack-ops status notifier checked timestamp invalid');
  process.exit(1);
}
const checkedAgeMs = Date.now() - checkedAt;
if (checkedAgeMs > maxAgeMs || checkedAgeMs < -60_000) {
  console.error(`post-retirement-smoke: edutrack-ops status notifier checked timestamp stale (${Math.round(checkedAgeMs / 1000)}s)`);
  process.exit(1);
}
// Notifier waits OPS_NOTIFIER_POLL_MS *after* dispatchPending completes, so one full pass spans
// poll_ms + DB loop work; allow 2 * poll_ms (min poll_ms + 1000ms) for poll sleep jitter.
const allowedDispatchAgeMs = Math.max(cycleMs * 2, cycleMs + 1000);
const dispatchAgeMs = checkedAt - dispatchedAt;
if (dispatchAgeMs > allowedDispatchAgeMs || dispatchAgeMs < -60_000) {
  console.error(
    `post-retirement-smoke: edutrack-ops status notifier dispatch stale (${dispatchAgeMs}ms > ${allowedDispatchAgeMs}ms)`
  );
  process.exit(1);
}
NODE

actual_freeze=$(edutrack-ops freeze status --live) || fail 'edutrack-ops freeze status --live failed'
actual_freeze=${actual_freeze//$'\r'/}
actual_freeze=${actual_freeze//$'\n'/}
[[ ${actual_freeze} == "${EXPECT_FREEZE}" ]] || fail "FREEZE_STATE_MISMATCH: expected ${EXPECT_FREEZE}, got ${actual_freeze}"

if ! ss -ltn >"${SS_OUT}"; then
  fail 'ss -ltn failed'
fi
if awk 'NR > 1 && $4 ~ /:3100$/ { found = 1 } END { exit found ? 0 : 1 }' "${SS_OUT}"; then
  fail 'legacy listener :3100 is still present in ss -ltn'
fi

echo "post-retirement-smoke: PASS (phase=${PHASE}, expect-freeze=${EXPECT_FREEZE})"
