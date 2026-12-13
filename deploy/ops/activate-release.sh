#!/usr/bin/env bash
set -euo pipefail
umask 022

SCRIPT_DIR="$(unset CDPATH; cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly MANIFEST_TOOL="$SCRIPT_DIR/release-manifest.mjs"
TEST_TMP_DIRECTORY=/tmp
readonly TEST_TMP_DIRECTORY
fail() { printf '%s\n' "$1" >&2; exit 1; }

test_root() {
  local candidate resolved parent
  [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]] || fail RELEASE_TEST_MODE_REQUIRED
  candidate="${EDUTRACK_OPS_RELEASE_TEST_ROOT:-}"
  [[ -d "$candidate" && ! -L "$candidate" ]] || fail RELEASE_TEST_ROOT_INVALID
  resolved="$(unset CDPATH; cd -P -- "$candidate" && pwd)" || fail RELEASE_TEST_ROOT_INVALID
  parent="$(dirname -- "$resolved")"
  [[ "$parent" == "$TEST_TMP_DIRECTORY" && "${resolved##*/}" == edutrack-ops-release-test-* ]] || fail RELEASE_TEST_ROOT_INVALID
  [[ -d "$candidate/releases" && ! -L "$candidate" && ! -L "$candidate/releases" ]] || fail RELEASE_TEST_ROOT_INVALID
  printf '%s\n' "$resolved"
}

test_command() {
  local candidate resolved
  candidate="$1"
  [[ -n "$candidate" && -f "$candidate" && -x "$candidate" && ! -L "$candidate" ]] || return 1
  resolved="$(readlink -f -- "$candidate" 2>/dev/null)" || return 1
  [[ "$resolved" == "$RELEASE_ROOT"/* && -f "$resolved" && -x "$resolved" ]] || return 1
  printf '%s\n' "$resolved"
}

test_directory_path() {
  local target="$1" relative current segment
  local -a segments
  [[ "$target" == "$RELEASE_ROOT/"* ]] || fail RELEASE_TEST_DIRECTORY_INVALID
  relative="${target#"$RELEASE_ROOT"/}"
  current="$RELEASE_ROOT"
  IFS=/ read -r -a segments <<< "$relative"
  for segment in "${segments[@]}"; do
    [[ -n "$segment" && "$segment" != . && "$segment" != .. ]] || fail RELEASE_TEST_DIRECTORY_INVALID
    current="$current/$segment"
    [[ ! -L "$current" && ( ! -e "$current" || -d "$current" ) ]] || fail RELEASE_TEST_DIRECTORY_INVALID
  done
}

ensure_test_directory() {
  local target="$1" relative current segment resolved
  local -a segments
  test_directory_path "$target"
  relative="${target#"$RELEASE_ROOT"/}"
  current="$RELEASE_ROOT"
  IFS=/ read -r -a segments <<< "$relative"
  for segment in "${segments[@]}"; do
    current="$current/$segment"
    if [[ ! -e "$current" ]]; then mkdir -- "$current" || fail RELEASE_TEST_DIRECTORY_INVALID; fi
    [[ -d "$current" && ! -L "$current" ]] || fail RELEASE_TEST_DIRECTORY_INVALID
  done
  resolved="$(unset CDPATH; cd -P -- "$target" && pwd)" || fail RELEASE_TEST_DIRECTORY_INVALID
  [[ "$resolved" == "$RELEASE_ROOT/"* ]] || fail RELEASE_TEST_DIRECTORY_INVALID
}

if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then
  RELEASE_ROOT="$(test_root)" || exit 1
  readonly RELEASE_ROOT
  readonly UNIT_DIRECTORY="$RELEASE_ROOT/installed/systemd"
  readonly NGINX_DIRECTORY="$RELEASE_ROOT/installed/nginx"
  NGINX_LOG_FORMAT="${EDUTRACK_OPS_TEST_NGINX_LOG_FORMAT:-$RELEASE_ROOT/host/edutrack-ops-safe-log.conf}"
  [[ "$NGINX_LOG_FORMAT" == "$RELEASE_ROOT/"* ]] || fail RELEASE_TEST_NGINX_LOG_FORMAT_INVALID
  readonly NGINX_LOG_FORMAT
  SYSTEMCTL="$(test_command "${EDUTRACK_OPS_TEST_SYSTEMCTL:-}")" || fail RELEASE_TEST_SYSTEMCTL_INVALID
  readonly SYSTEMCTL
  NGINX="$(test_command "${EDUTRACK_OPS_TEST_NGINX:-}")" || fail RELEASE_TEST_NGINX_INVALID
  readonly NGINX
  readonly SYSTEMD_ANALYZE="$SYSTEMCTL"
  readonly HOST_PREFIX="$RELEASE_ROOT/installed"
  readonly FENCE_DIRECTORY="$HOST_PREFIX/nginx-freeze.d"
  readonly LOCK_DIRECTORY="$HOST_PREFIX/run"
  SYSTEMD_RUN=''
  if [[ -n "${EDUTRACK_OPS_TEST_SYSTEMD_RUN:-}" ]]; then
    SYSTEMD_RUN="$(test_command "$EDUTRACK_OPS_TEST_SYSTEMD_RUN")" || fail RELEASE_TEST_SYSTEMD_RUN_INVALID
  fi
  readonly SYSTEMD_RUN
  readonly API_ENV_FILE="$RELEASE_ROOT/installed/etc/edutrack-ops/api.env"
  readonly API_CREDENTIAL_DIRECTORY="$RELEASE_ROOT/installed/etc/edutrack-ops/credentials"
  readonly API_WORKING_DIRECTORY="$RELEASE_ROOT/current"
else
  [[ -z "${EDUTRACK_OPS_RELEASE_TEST_ROOT:-}${EDUTRACK_OPS_TEST_SYSTEMCTL:-}${EDUTRACK_OPS_TEST_NGINX:-}${EDUTRACK_OPS_TEST_NGINX_LOG_FORMAT:-}${EDUTRACK_OPS_TEST_SYSTEMD_RUN:-}${EDUTRACK_OPS_TEST_RUNUSER:-}" ]] || fail RELEASE_TEST_OVERRIDE_FORBIDDEN
  readonly RELEASE_ROOT=/srv/edutrack-ops
  readonly UNIT_DIRECTORY=/etc/systemd/system
  readonly NGINX_DIRECTORY=/etc/nginx/conf.d
  readonly NGINX_LOG_FORMAT=/etc/nginx/conf.d/edutrack-ops-safe-log.conf
  [[ "$(id -u)" == 0 ]] || fail RELEASE_ROOT_REQUIRED
  [[ -x /usr/bin/systemctl && -f /usr/bin/systemctl ]] || fail RELEASE_SYSTEMCTL_ABSENT
  [[ -x /usr/sbin/nginx && -f /usr/sbin/nginx ]] || fail RELEASE_NGINX_ABSENT
  [[ -x /usr/bin/systemd-analyze && -f /usr/bin/systemd-analyze ]] || fail RELEASE_SYSTEMD_ANALYZE_ABSENT
  [[ -x /usr/bin/systemd-run && -f /usr/bin/systemd-run ]] || fail RELEASE_SYSTEMD_RUN_ABSENT
  readonly SYSTEMCTL=/usr/bin/systemctl
  readonly NGINX=/usr/sbin/nginx
  readonly SYSTEMD_ANALYZE=/usr/bin/systemd-analyze
  readonly HOST_PREFIX=''
  readonly FENCE_DIRECTORY=/etc/nginx/edutrack-freeze.d
  readonly LOCK_DIRECTORY=/run/edutrack-ops
  readonly SYSTEMD_RUN=/usr/bin/systemd-run
  readonly API_ENV_FILE=/etc/edutrack-ops/api.env
  readonly API_CREDENTIAL_DIRECTORY=/etc/edutrack-ops/credentials
  readonly API_WORKING_DIRECTORY=/srv/edutrack-ops/current
fi
readonly FREEZE_INCLUDE='include /etc/nginx/edutrack-freeze.d/*.conf;'
readonly CLI_RELATIVE=apps/api/dist/bin/edutrack-ops-cli
# Host-absolute paths declared by a topology (retiredFlag, binLinks.from) live under HOST_PREFIX in test mode.
host_path() { printf '%s%s\n' "$HOST_PREFIX" "$1"; }

readonly SHA="${1:-}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail RELEASE_SHA_INVALID
readonly RELEASE="$RELEASE_ROOT/releases/$SHA"
[[ -d "$RELEASE" && ! -L "$RELEASE" ]] || fail RELEASE_TARGET_ABSENT
[[ -f "$RELEASE/.release-source.json" && -f "$RELEASE/.release-manifest.json" ]] || fail RELEASE_MARKER_ABSENT
node "$MANIFEST_TOOL" verify "$RELEASE" >/dev/null

# shellcheck disable=SC2016 # JavaScript template interpolation must reach Node literally.
node -e '
const fs=require("node:fs"), crypto=require("node:crypto"); try { const marker=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const manifest=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); const digest=crypto.createHash("sha256").update(`${JSON.stringify(manifest)}\n`).digest("hex"); if (marker.gitSha!==process.argv[3] || !/^[0-9a-f]{40}$/.test(marker.treeSha) || marker.manifestDigest!==digest || Object.keys(marker).some((key)=>!["gitSha","treeSha","manifestDigest"].includes(key))) process.exit(1); } catch { process.exit(1); }
' "$RELEASE/.release-source.json" "$RELEASE/.release-manifest.json" "$SHA" || fail RELEASE_MARKER_INVALID

if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then
  test_directory_path "$RELEASE_ROOT/.activation-tmp"
  test_directory_path "$UNIT_DIRECTORY"
  test_directory_path "$NGINX_DIRECTORY"
  test_directory_path "$(dirname -- "$NGINX_LOG_FORMAT")"
fi

# ---- Topology (release-topology.json) -------------------------------------------------------
# Emits tab-separated lines: floor, unit, vhost, ext, listener, bin. A release without a topology
# file is the legacy shape (the eight units and the man vhost), so older releases keep working.
topology_lines() {
  node -e '
const fs = require("node:fs");
const [file, mode] = process.argv.slice(1);
const LEGACY_UNITS = [
  "edutrack-ops-api.service", "edutrack-ops-web.service", "edutrack-ops-collector.service",
  "edutrack-ops-collector-failed@.service", "edutrack-ops-processor.service",
  "edutrack-ops-notifier.service", "edutrack-ops-sql-worker.service", "edutrack-ops-migrate.service"
];
const bad = () => process.exit(1);
let t;
if (!fs.existsSync(file)) {
  if (mode === "required") process.exit(2);
  t = {
    units: LEGACY_UNITS,
    nginx: {
      vhosts: [{ name: "man", file: "man.thienuy.edu.vn-api.conf", serverNames: ["man.thienuy.edu.vn"], retiredFlag: "/etc/edutrack-ops/man-retired" }],
      externalVhosts: [{ serverNames: ["vps.thienuy.edu.vn"] }]
    },
    listeners: []
  };
} else {
  try { t = JSON.parse(fs.readFileSync(file, "utf8")); } catch { bad(); }
}
const unitRe = /^edutrack-ops-[a-z0-9-]+(?:@)?\.service$/;
const socketRe = /^edutrack-ops-[a-z0-9-]+\.socket$/;
const fileRe = /^[A-Za-z0-9][A-Za-z0-9._-]*\.conf$/;
const hostRe = /^[A-Za-z0-9.*-]+$/;
const absRe = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const relRe = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
if (!t || typeof t !== "object" || !Array.isArray(t.units) || !t.nginx || !Array.isArray(t.nginx.vhosts)) bad();
if (!t.units.every((u) => typeof u === "string" && unitRe.test(u)) || new Set(t.units).size !== t.units.length) bad();
if (!LEGACY_UNITS.every((u) => t.units.includes(u))) bad();
if (!Array.isArray(t.sockets ?? []) || !(t.sockets ?? []).every((u) => typeof u === "string" && socketRe.test(u)) || new Set(t.sockets ?? []).size !== (t.sockets ?? []).length) bad();
const out = [["floor", t.freezeFloor === true ? "1" : "0"]];
for (const u of t.units) out.push(["unit", u]);
for (const u of t.sockets ?? []) out.push(["socket", u]);
for (const v of t.nginx.vhosts) {
  if (!v || typeof v.name !== "string" || !/^[a-z0-9-]+$/.test(v.name) || typeof v.file !== "string" || !fileRe.test(v.file)) bad();
  if (!Array.isArray(v.serverNames) || v.serverNames.length === 0 || !v.serverNames.every((n) => typeof n === "string" && hostRe.test(n))) bad();
  if (v.retiredFlag !== undefined && (typeof v.retiredFlag !== "string" || !absRe.test(v.retiredFlag) || v.retiredFlag.includes(".."))) bad();
  out.push(["vhost", v.name, v.file, v.retiredFlag ?? "-", v.serverNames.join(",")]);
}
for (const e of t.nginx.externalVhosts ?? []) {
  if (!e || !Array.isArray(e.serverNames) || e.serverNames.length === 0 || !e.serverNames.every((n) => typeof n === "string" && hostRe.test(n))) bad();
  out.push(["ext", e.serverNames.join(",")]);
}
for (const l of t.listeners ?? []) {
  if (!l || typeof l.unit !== "string" || !unitRe.test(l.unit) || !Number.isInteger(l.port) || l.port < 1 || l.port > 65535) bad();
  out.push(["listener", l.unit, String(l.port)]);
}
for (const b of t.binLinks ?? []) {
  if (!b || typeof b.from !== "string" || !absRe.test(b.from) || b.from.includes("..") || typeof b.to !== "string" || !relRe.test(b.to) || b.to.includes("..")) bad();
  out.push(["bin", b.from, b.to]);
}
process.stdout.write(out.map((line) => line.join("\t")).join("\n") + "\n");
' "$1" "$2"
}
topo_field() { awk -F'\t' -v kind="$2" '$1 == kind { print }' <<< "$1"; }

TARGET_TOPOLOGY="$(topology_lines "$RELEASE/deploy/ops/release-topology.json" required)" || {
  [[ -f "$RELEASE/deploy/ops/release-topology.json" ]] && fail RELEASE_TOPOLOGY_INVALID
  fail RELEASE_TOPOLOGY_ABSENT
}
readonly TARGET_TOPOLOGY
[[ ! -L "$RELEASE/deploy/ops/release-topology.json" ]] || fail RELEASE_TOPOLOGY_INVALID

previous=''
if [[ -L "$RELEASE_ROOT/current" ]]; then
  candidate="$(readlink -f -- "$RELEASE_ROOT/current" 2>/dev/null || true)"
  [[ "$candidate" == "$RELEASE_ROOT/releases/"* && -d "$candidate" && ! -L "$candidate" ]] || fail RELEASE_PREVIOUS_POINTER_INVALID
  previous="$candidate"
elif [[ -e "$RELEASE_ROOT/current" ]]; then
  fail RELEASE_PREVIOUS_POINTER_INVALID
fi
if [[ -n "$previous" && -f "$previous/deploy/ops/release-topology.json" && ! -L "$previous/deploy/ops/release-topology.json" ]]; then
  CURRENT_TOPOLOGY="$(topology_lines "$previous/deploy/ops/release-topology.json" required)" || fail RELEASE_PREVIOUS_TOPOLOGY_INVALID
else
  CURRENT_TOPOLOGY="$(topology_lines /nonexistent optional)"
fi
readonly CURRENT_TOPOLOGY

topology_units() { topo_field "$1" unit | cut -f2; }
topology_sockets() { topo_field "$1" socket | cut -f2; }
sorted_nonempty() { printf '%s\n' "$@" | awk 'NF' | sort; }
# Active vhost lines (name, file, retiredFlag, names) of a topology: retired vhosts are dropped.
topology_active_vhosts() {
  local line flag
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    flag="$(cut -f4 <<< "$line")"
    if [[ "$flag" != '-' && -e "$(host_path "$flag")" ]]; then continue; fi
    printf '%s\n' "$line"
  done < <(topo_field "$1" vhost)
}
topology_active_names() {
  { topology_active_vhosts "$1" | cut -f5; topo_field "$1" ext | cut -f2; } | tr ',' '\n' | awk 'NF' | sort -u
}

mapfile -t UNITS < <(topology_units "$TARGET_TOPOLOGY" | awk 'NF')
mapfile -t CURRENT_UNITS < <(topology_units "$CURRENT_TOPOLOGY" | awk 'NF')
mapfile -t NEW_UNITS < <(comm -23 <(sorted_nonempty "${UNITS[@]}") <(sorted_nonempty "${CURRENT_UNITS[@]}") | awk 'NF')
mapfile -t REMOVED_UNITS < <(comm -13 <(sorted_nonempty "${UNITS[@]}") <(sorted_nonempty "${CURRENT_UNITS[@]}") | awk 'NF')
mapfile -t SOCKETS < <(topology_sockets "$TARGET_TOPOLOGY" | awk 'NF')
mapfile -t CURRENT_SOCKETS < <(topology_sockets "$CURRENT_TOPOLOGY" | awk 'NF')
mapfile -t NEW_SOCKETS < <(comm -23 <(sorted_nonempty "${SOCKETS[@]}") <(sorted_nonempty "${CURRENT_SOCKETS[@]}") | awk 'NF')
mapfile -t REMOVED_SOCKETS < <(comm -13 <(sorted_nonempty "${SOCKETS[@]}") <(sorted_nonempty "${CURRENT_SOCKETS[@]}") | awk 'NF')
mapfile -t ACTIVE_VHOST_LINES < <(topology_active_vhosts "$TARGET_TOPOLOGY" | awk 'NF')
mapfile -t BIN_LINES < <(topo_field "$TARGET_TOPOLOGY" bin | awk 'NF')
TARGET_FLOOR="$(topo_field "$TARGET_TOPOLOGY" floor | cut -f2)"
CURRENT_FLOOR="$(topo_field "$CURRENT_TOPOLOGY" floor | cut -f2)"
FLOOR_ACTIVE=0
FREEZE_CLI_RELEASE="$RELEASE"
if [[ "$CURRENT_FLOOR" == 1 ]]; then FLOOR_ACTIVE=1; FREEZE_CLI_RELEASE="$previous"; fi
if [[ "$TARGET_FLOOR" == 1 ]]; then FLOOR_ACTIVE=1; fi

ALL_SYSTEMD_UNITS=("${UNITS[@]}" "${SOCKETS[@]}")
for unit in "${ALL_SYSTEMD_UNITS[@]}"; do [[ -f "$RELEASE/deploy/ops/systemd/$unit" && ! -L "$RELEASE/deploy/ops/systemd/$unit" ]] || fail RELEASE_UNIT_ASSET_ABSENT; done
VHOST_FILES=()
for line in "${ACTIVE_VHOST_LINES[@]}"; do
  file="$(cut -f3 <<< "$line")"
  [[ -f "$RELEASE/deploy/ops/nginx/$file" && ! -L "$RELEASE/deploy/ops/nginx/$file" ]] || fail RELEASE_NGINX_ASSET_ABSENT
  VHOST_FILES+=("$file")
  if [[ "$file" == man.thienuy.edu.vn-api.conf ]]; then
    node -e '
const fs=require("node:fs"); const value=fs.readFileSync(process.argv[1],"utf8");
if (!/location (?:\^~ )?\/api\/v1\//.test(value) || !/location = \/api\/zalo-bot\/webhook/.test(value) || !/location = \/api\/session \{[\s\S]*?return 410;/.test(value) || /location \/api\/ \{/.test(value)) process.exit(1);
' "$RELEASE/deploy/ops/nginx/$file" || fail RELEASE_PUBLIC_ROUTING_INVALID
  fi
done
BIN_FROM=(); BIN_TO=()
for line in "${BIN_LINES[@]}"; do
  to="$(cut -f3 <<< "$line")"
  [[ -f "$RELEASE/$to" && ! -L "$RELEASE/$to" ]] || fail RELEASE_BINLINK_TARGET_ABSENT
  BIN_FROM+=("$(cut -f2 <<< "$line")"); BIN_TO+=("$to")
done
for required in \
  apps/api/dist/apps/api/src/runtime/main.js \
  apps/api/dist/bin/edutrack-ops \
  apps/api/dist/bin/edutrack-ops-test-mode-policy.sh \
  apps/api/dist/bin/edutrack-ops-cli \
  apps/notifier/dist/apps/notifier/src/runtime/main.js \
  apps/processor/dist/apps/processor/src/runtime/main.js \
  apps/sql-worker/dist/apps/sql-worker/src/index.js \
  apps/web/dist/server/web-entry.js \
  apps/web/dist/server/collector-entry.js \
  apps/web/dist/server/failsafe-entry.js; do
  [[ -f "$RELEASE/$required" && ! -L "$RELEASE/$required" ]] || fail RELEASE_REQUIRED_FILE_ABSENT
done
if [[ " ${UNITS[*]} " == *" edutrack-ops-alert-verifier.service "* ]]; then
  [[ -f "$RELEASE/apps/notifier/dist/apps/notifier/src/runtime/opsAlertVerifierMain.js" && ! -L "$RELEASE/apps/notifier/dist/apps/notifier/src/runtime/opsAlertVerifierMain.js" ]] || fail RELEASE_REQUIRED_FILE_ABSENT
fi

"$SYSTEMD_ANALYZE" verify "${ALL_SYSTEMD_UNITS[@]/#/$RELEASE/deploy/ops/systemd/}" >/dev/null 2>&1 || fail RELEASE_SYSTEMD_PREFLIGHT_FAILED

[[ -f "$NGINX_LOG_FORMAT" && ! -L "$NGINX_LOG_FORMAT" ]] || fail RELEASE_NGINX_LOG_FORMAT_ABSENT

if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then
  TEMP_DIRECTORY="$RELEASE_ROOT/.activation-tmp"
  ensure_test_directory "$TEMP_DIRECTORY"
else
  TEMP_DIRECTORY=/tmp
fi
nginx_preflight="$(mktemp "$TEMP_DIRECTORY/edutrack-ops-nginx-preflight.XXXXXX")"
trap 'rm -f -- "$nginx_preflight"' EXIT
{
  printf 'events {}\nhttp {'
  printf ' include %s;' "$NGINX_LOG_FORMAT"
  for file in "${VHOST_FILES[@]}"; do printf ' include %s;' "$RELEASE/deploy/ops/nginx/$file"; done
  printf ' }\n'
} > "$nginx_preflight"
"$NGINX" -t -c "$nginx_preflight" >/dev/null 2>&1 || fail RELEASE_NGINX_PREFLIGHT_FAILED
rm -f -- "$nginx_preflight"
trap - EXIT

# ---- Freeze fence (only once a release declares freezeFloor) --------------------------------
# The DB freeze flag is read LIVE through the edutrack-ops CLI (never from /run/.../freeze-state),
# inside a transient service with the API identity, EnvironmentFile and loaded credentials.
# Credential values stay in systemd's credential directory, never in argv, env or logs.
freeze_live() {
  local cli="$FREEZE_CLI_RELEASE/$CLI_RELATIVE" out credential
  local -a systemd_args=(
    --quiet
    --wait
    --pipe
    --collect
    --service-type=oneshot
    --unit=edutrack-ops-freeze-probe
    --uid=edutrack-ops-api
    --gid=edutrack-ops-api
    --working-directory="$API_WORKING_DIRECTORY"
    --property="EnvironmentFile=$API_ENV_FILE"
    --property=Environment=OPS_SECRET_DIRECTORY=%d
    --property="SupplementaryGroups=edutrack-config-api edutrack-ops-sql"
    --property=TimeoutStartSec=15s
    --property=TimeoutStopSec=5s
    --property=NoNewPrivileges=yes
    --property=PrivateTmp=yes
    --property=ProtectHome=yes
    --property=ProtectSystem=strict
    --property="RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6"
  )
  # Keep these references aligned with edutrack-ops-api.service.
  local -a credentials=(
    ops-database-url
    ops-session-pepper
    ops-rate-limit-pepper
    ops-auth-session-pepper
    ops-mfa-encryption-key
    ops-password-fingerprint-pepper
    ops-legacy-monitoring-hmac
    browser-context-edutrack-v1
    config-agent-protocol-hmac
    ops-telemetry-hmac
    platform-verifier-database-url
  )
  [[ -f "$cli" && -x "$cli" && ! -L "$cli" && -n "$SYSTEMD_RUN" && -x "$SYSTEMD_RUN" ]] || return 1
  if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then
    test_directory_path "$API_CREDENTIAL_DIRECTORY"
  fi
  [[ -f "$API_ENV_FILE" && ! -L "$API_ENV_FILE" && -d "$API_CREDENTIAL_DIRECTORY" && ! -L "$API_CREDENTIAL_DIRECTORY" ]] || return 1
  for credential in "${credentials[@]}"; do
    systemd_args+=(--property="LoadCredential=$credential:$API_CREDENTIAL_DIRECTORY/$credential")
  done
  if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then
    systemd_args+=(--property="Environment=EDUTRACK_OPS_RELEASE_TEST_ROOT=$RELEASE_ROOT")
  fi
  out="$(env -i PATH=/usr/bin:/bin "$SYSTEMD_RUN" "${systemd_args[@]}" "$cli" freeze status --live 2>/dev/null)" || return 1
  [[ "$out" == on || "$out" == off ]] || return 1
  printf '%s\n' "$out"
}
fence_present() {
  [[ -d "$FENCE_DIRECTORY" && ! -L "$FENCE_DIRECTORY" ]] || return 1
  compgen -G "$FENCE_DIRECTORY/*.conf" >/dev/null
}
GATE_CODE=0
GATE_MESSAGE=''
freeze_gate() {
  local state
  state="$(freeze_live)" || { GATE_CODE=5; GATE_MESSAGE=FREEZE_STATE_UNKNOWN; return 1; }
  if [[ "$state" == on ]] && ! fence_present; then GATE_CODE=3; GATE_MESSAGE=FREEZE_FENCE_MISSING; return 1; fi
  return 0
}
# Every active (non-retired Ops vhost + external) server name must have the fence include in EACH of
# its proxying server blocks of the effective nginx configuration. Redirect-only blocks are exempt.
validate_fence_include() {
  local names_topology="$1" names
  names="$(topology_active_names "$names_topology")"
  "$NGINX" -T 2>/dev/null | node -e '
const text = require("node:fs").readFileSync(0, "utf8").replace(/#[^\n]*/g, "");
const required = process.argv.slice(1);
const include = /include\s+\/etc\/nginx\/edutrack-freeze\.d\/\*\.conf\s*;/;
const blocks = [];
const re = /\bserver\s*\{/g;
let match;
while ((match = re.exec(text))) {
  let depth = 1, i = re.lastIndex;
  while (i < text.length && depth > 0) { const c = text[i++]; if (c === "{") depth++; else if (c === "}") depth--; }
  const body = text.slice(re.lastIndex, i);
  const names = [...body.matchAll(/server_name\s+([^;]+);/g)].flatMap((m) => m[1].trim().split(/\s+/));
  blocks.push({ names, proxy: /\bproxy_pass\b/.test(body), include: include.test(body) });
  re.lastIndex = i;
}
for (const name of required) {
  const proxying = blocks.filter((b) => b.names.includes(name) && b.proxy);
  if (proxying.length === 0 || proxying.some((b) => !b.include)) process.exit(1);
}
' ${names}
}
validate_restored_fence_snapshot() {
  local topology="$1" line file name_list
  local -a names=()
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    file="$(cut -f3 <<< "$line")"
    name_list="$(cut -f5 <<< "$line")"
    IFS=',' read -r -a names <<< "$name_list"
    local restored="$NGINX_DIRECTORY/$file"
    [[ -f "$restored" && ! -L "$restored" ]] || return 1
    node -e '
const fs = require("node:fs");
const source = fs.readFileSync(process.argv[1], "utf8").replace(/#[^\n]*/g, "");
const required = process.argv.slice(2);
const include = /include\s+\/etc\/nginx\/edutrack-freeze\.d\/\*\.conf\s*;/;
const blocks = [];
const re = /\bserver\s*\{/g;
let match;
while ((match = re.exec(source))) {
  let depth = 1, i = re.lastIndex;
  while (i < source.length && depth > 0) { const c = source[i++]; if (c === "{") depth++; else if (c === "}") depth--; }
  if (depth !== 0) process.exit(1);
  const body = source.slice(re.lastIndex, i);
  const serverNames = [...body.matchAll(/server_name\s+([^;]+);/g)].flatMap((m) => m[1].trim().split(/\s+/));
  if (/\bproxy_pass\b/.test(body) && serverNames.some((name) => required.includes(name))) {
    blocks.push({ serverNames, hasInclude: include.test(body) });
  }
  re.lastIndex = i;
}
if (required.some((name) => !blocks.some((block) => block.serverNames.includes(name))) || blocks.some((block) => !block.hasInclude)) process.exit(1);
' "$restored" "${names[@]}" || return 1
  done < <(topology_active_vhosts "$topology")
}
invalidate_freeze_fence_verification() {
  local path="$LOCK_DIRECTORY/freeze-fence-verified"
  if [[ -L "$path" || ( -e "$path" && ! -f "$path" ) ]]; then return 1; fi
  rm -f -- "$path"
}
write_freeze_fence_verification() {
  local sha="$1" path="$LOCK_DIRECTORY/freeze-fence-verified" temporary
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  temporary="$(mktemp "$LOCK_DIRECTORY/.freeze-fence-verified.XXXXXX")" || return 1
  chmod 0644 -- "$temporary" || { rm -f -- "$temporary"; return 1; }
  printf 'freeze-fence-v1 %s\n' "$sha" > "$temporary" || { rm -f -- "$temporary"; return 1; }
  mv -f -- "$temporary" "$path"
}
if [[ "$FLOOR_ACTIVE" == 1 ]]; then
  if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then ensure_test_directory "$LOCK_DIRECTORY"; else mkdir -p -- "$LOCK_DIRECTORY"; fi
  exec 9>"$LOCK_DIRECTORY/activate.lock"
  flock -w 60 9 || fail ACTIVATE_LOCK_BUSY
  if ! freeze_gate; then printf '%s\n' "$GATE_MESSAGE" >&2; exit "$GATE_CODE"; fi
  invalidate_freeze_fence_verification || fail FREEZE_FENCE_STATE_INVALID
fi

readonly SERVICES=(
  edutrack-ops-migrate.service
  edutrack-ops-api.service
  edutrack-ops-sql-worker.service
  edutrack-ops-processor.service
  edutrack-ops-notifier.service
  edutrack-ops-web.service
  edutrack-ops-collector.service
)
transaction_directory="$(mktemp -d "$TEMP_DIRECTORY/edutrack-ops-activate.XXXXXX")"
cleanup_transaction() {
  local target="${transaction_directory:-}"
  [[ -n "$target" && "$target" == "$TEMP_DIRECTORY"/edutrack-ops-activate.* ]] || return 0
  [[ ! -L "$target" && ( ! -e "$target" || -d "$target" ) ]] || return 1
  rm -rf -- "$target" || return 1
  transaction_directory=''
}
trap cleanup_transaction EXIT
chmod 0700 -- "$transaction_directory" || fail RELEASE_TRANSACTION_DIRECTORY_INVALID

declare -a CONFIG_DESTINATIONS CONFIG_SOURCES CONFIG_STATE CONFIG_MODE SERVICE_ACTIVE CANDIDATE_ATTEMPTED REMOVED_ACTIVE SOCKET_ACTIVE REMOVED_SOCKET_ACTIVE BIN_STATE BIN_PREVIOUS
for unit in "${ALL_SYSTEMD_UNITS[@]}"; do
  CONFIG_DESTINATIONS+=("$UNIT_DIRECTORY/$unit")
  CONFIG_SOURCES+=("$RELEASE/deploy/ops/systemd/$unit")
done
for file in "${VHOST_FILES[@]}"; do
  CONFIG_DESTINATIONS+=("$NGINX_DIRECTORY/$file")
  CONFIG_SOURCES+=("$RELEASE/deploy/ops/nginx/$file")
done
for index in "${!CONFIG_DESTINATIONS[@]}"; do
  if [[ -e "${CONFIG_DESTINATIONS[$index]}" || -L "${CONFIG_DESTINATIONS[$index]}" ]]; then
    [[ -f "${CONFIG_DESTINATIONS[$index]}" && ! -L "${CONFIG_DESTINATIONS[$index]}" ]] || fail RELEASE_PRIOR_CONFIG_INVALID
    CONFIG_STATE[index]=present
    CONFIG_MODE[index]="$(stat -c '%a' -- "${CONFIG_DESTINATIONS[$index]}")" || fail RELEASE_CONFIG_SNAPSHOT_FAILED
    cp -p -- "${CONFIG_DESTINATIONS[$index]}" "$transaction_directory/config-$index" || fail RELEASE_CONFIG_SNAPSHOT_FAILED
  else
    CONFIG_STATE[index]=absent
  fi
done
for service in "${SERVICES[@]}"; do
  [[ -n "$service" ]] || continue
  if "$SYSTEMCTL" is-active --quiet "$service"; then SERVICE_ACTIVE+=(active); else SERVICE_ACTIVE+=(inactive); fi
done
for unit in "${REMOVED_UNITS[@]}"; do
  [[ -n "$unit" ]] || continue
  if "$SYSTEMCTL" is-active --quiet "$unit"; then REMOVED_ACTIVE+=(active); else REMOVED_ACTIVE+=(inactive); fi
done
for unit in "${SOCKETS[@]}"; do
  [[ -n "$unit" ]] || continue
  if "$SYSTEMCTL" is-active --quiet "$unit"; then SOCKET_ACTIVE+=(active); else SOCKET_ACTIVE+=(inactive); fi
done
for unit in "${REMOVED_SOCKETS[@]}"; do
  [[ -n "$unit" ]] || continue
  if "$SYSTEMCTL" is-active --quiet "$unit"; then REMOVED_SOCKET_ACTIVE+=(active); else REMOVED_SOCKET_ACTIVE+=(inactive); fi
done
for index in "${!BIN_FROM[@]}"; do
  destination="$(host_path "${BIN_FROM[$index]}")"
  if [[ -L "$destination" ]]; then
    BIN_STATE[index]=link
    BIN_PREVIOUS[index]="$(readlink -- "$destination")"
  elif [[ -e "$destination" ]]; then
    fail RELEASE_BINLINK_DESTINATION_INVALID
  else
    BIN_STATE[index]=absent
  fi
done

rollback() {
  local primary="$1" code="${2:-1}" skip_reload="${3:-0}" rollback_failed=0 index service state destination
  for index in "${!SERVICES[@]}"; do
    [[ -n "${SERVICES[$index]}" ]] || continue
    if [[ "${CANDIDATE_ATTEMPTED[$index]:-0}" == 1 ]]; then
      "$SYSTEMCTL" stop "${SERVICES[$index]}" >/dev/null 2>&1 || rollback_failed=1
    fi
  done
  for service in "${NEW_UNITS[@]}"; do
    [[ -n "$service" ]] || continue
    case "$service" in
      edutrack-ops-alert-verifier.service|edutrack-ops-alert-verifier-directory.service)
        "$SYSTEMCTL" stop "$service" >/dev/null 2>&1 || rollback_failed=1
        ;;
      *) "$SYSTEMCTL" disable --now "$service" >/dev/null 2>&1 || rollback_failed=1 ;;
    esac
  done
  for socket in "${NEW_SOCKETS[@]}"; do
    [[ -n "$socket" ]] || continue
    "$SYSTEMCTL" disable --now "$socket" >/dev/null 2>&1 || rollback_failed=1
  done
  if [[ -n "$previous" ]]; then swap_pointer "$previous" || rollback_failed=1; else rm -f -- "$RELEASE_ROOT/current" || rollback_failed=1; fi
  for index in "${!BIN_FROM[@]}"; do
    destination="$(host_path "${BIN_FROM[$index]}")"
    if [[ "${BIN_STATE[$index]}" == link ]]; then
      replace_link "${BIN_PREVIOUS[$index]}" "$destination" || rollback_failed=1
    else
      rm -f -- "$destination" || rollback_failed=1
    fi
  done
  for index in "${!CONFIG_DESTINATIONS[@]}"; do
    if [[ "${CONFIG_STATE[$index]}" == present ]]; then
      install -D -m "${CONFIG_MODE[$index]}" -- "$transaction_directory/config-$index" "${CONFIG_DESTINATIONS[$index]}" || rollback_failed=1
    else
      rm -f -- "${CONFIG_DESTINATIONS[$index]}" || rollback_failed=1
    fi
  done
  "$SYSTEMCTL" daemon-reload >/dev/null 2>&1 || rollback_failed=1
  for index in "${!SOCKETS[@]}"; do
    [[ -n "${SOCKETS[$index]}" ]] || continue
    if [[ "${SOCKET_ACTIVE[$index]:-inactive}" == active ]]; then
      "$SYSTEMCTL" restart "${SOCKETS[$index]}" >/dev/null 2>&1 || rollback_failed=1
    fi
  done
  for index in "${!REMOVED_SOCKETS[@]}"; do
    [[ -n "${REMOVED_SOCKETS[$index]}" ]] || continue
    if [[ "${REMOVED_SOCKET_ACTIVE[$index]:-inactive}" == active ]]; then
      "$SYSTEMCTL" enable --now "${REMOVED_SOCKETS[$index]}" >/dev/null 2>&1 || rollback_failed=1
    fi
  done
  for index in "${!SERVICES[@]}"; do
    service="${SERVICES[$index]}"
    [[ -n "$service" ]] || continue
    state="${SERVICE_ACTIVE[$index]}"
    if [[ "$state" == active ]]; then "$SYSTEMCTL" start "$service" >/dev/null 2>&1 || rollback_failed=1; fi
  done
  for index in "${!REMOVED_UNITS[@]}"; do
    [[ -n "${REMOVED_UNITS[$index]}" ]] || continue
    if [[ "${REMOVED_ACTIVE[$index]}" == active ]]; then
      case "${REMOVED_UNITS[$index]}" in
        edutrack-ops-alert-verifier.service|edutrack-ops-alert-verifier-directory.service) ;;
        *) "$SYSTEMCTL" enable --now "${REMOVED_UNITS[$index]}" >/dev/null 2>&1 || rollback_failed=1 ;;
      esac
    fi
  done
  if [[ "$skip_reload" != 1 && "$FLOOR_ACTIVE" == 1 ]]; then
    if ! validate_restored_fence_snapshot "$CURRENT_TOPOLOGY" || ! validate_fence_include "$CURRENT_TOPOLOGY" || ! "$NGINX" -t >/dev/null 2>&1; then
      printf 'RELEASE_ROLLBACK_FREEZE_INCLUDE_MISSING\n' >&2
      skip_reload=1
    fi
  fi
  if [[ "$skip_reload" != 1 ]]; then
    if [[ "$FLOOR_ACTIVE" == 1 ]]; then invalidate_freeze_fence_verification || rollback_failed=1; fi
    "$NGINX" -s reload >/dev/null 2>&1 || rollback_failed=1
    if [[ "$FLOOR_ACTIVE" == 1 ]] && ! validate_fence_include "$CURRENT_TOPOLOGY"; then
      printf 'RELEASE_ROLLBACK_FREEZE_INCLUDE_MISSING\n' >&2
    elif [[ "$FLOOR_ACTIVE" == 1 && "$CURRENT_FLOOR" == 1 && -n "$previous" ]]; then
      write_freeze_fence_verification "${previous##*/}" || rollback_failed=1
    fi
  fi
  cleanup_transaction || rollback_failed=1
  trap - EXIT
  if [[ "$rollback_failed" == 1 ]]; then printf 'RELEASE_ROLLBACK_FAILED primary=%s\n' "$primary" >&2; fi
  printf '%s\n' "$primary" >&2
  exit "$code"
}

swap_pointer() {
  local target="$1" temporary="$RELEASE_ROOT/.current.${SHA}.$$"
  ln -s -- "$target" "$temporary" || return 1
  if ! mv -T -- "$temporary" "$RELEASE_ROOT/current"; then rm -f -- "$temporary"; return 1; fi
}
replace_link() {
  local target="$1" destination="$2" temporary="${2}.activate.$$"
  ln -s -- "$target" "$temporary" || return 1
  if ! mv -T -- "$temporary" "$destination"; then rm -f -- "$temporary"; return 1; fi
}

for service in edutrack-ops-web.service edutrack-ops-collector.service; do "$SYSTEMCTL" stop "$service" || rollback RELEASE_WRITER_COHORT_STOP_FAILED; done
for service in edutrack-ops-web.service edutrack-ops-collector.service; do "$SYSTEMCTL" is-active --quiet "$service" && rollback RELEASE_WRITER_COHORT_ACTIVE; done

if [[ "${EDUTRACK_OPS_RELEASE_TEST_MODE:-}" == '1' ]]; then
  ensure_test_directory "$UNIT_DIRECTORY"
  ensure_test_directory "$NGINX_DIRECTORY"
  for index in "${!BIN_FROM[@]}"; do ensure_test_directory "$(dirname -- "$(host_path "${BIN_FROM[$index]}")")"; done
else
  mkdir -p -- "$UNIT_DIRECTORY" "$NGINX_DIRECTORY" || rollback RELEASE_CONFIG_DIRECTORY_FAILED
  for index in "${!BIN_FROM[@]}"; do [[ -d "$(dirname -- "${BIN_FROM[$index]}")" ]] || rollback RELEASE_BINLINK_DIRECTORY_ABSENT; done
fi
for index in "${!CONFIG_DESTINATIONS[@]}"; do
  if [[ -e "${CONFIG_DESTINATIONS[$index]}" || -L "${CONFIG_DESTINATIONS[$index]}" ]]; then
    [[ -f "${CONFIG_DESTINATIONS[$index]}" && ! -L "${CONFIG_DESTINATIONS[$index]}" ]] || rollback RELEASE_CONFIG_DESTINATION_INVALID
  fi
  install -m 0644 -- "${CONFIG_SOURCES[$index]}" "${CONFIG_DESTINATIONS[$index]}" || rollback RELEASE_CONFIG_INSTALL_FAILED
done
"$SYSTEMCTL" daemon-reload || rollback RELEASE_DAEMON_RELOAD_FAILED

swap_pointer "$RELEASE" || rollback RELEASE_POINTER_SWAP_FAILED
for index in "${!BIN_FROM[@]}"; do
  replace_link "$RELEASE/${BIN_TO[$index]}" "$(host_path "${BIN_FROM[$index]}")" || rollback RELEASE_BINLINK_FAILED
done

for index in 0 1 2; do
  service="${SERVICES[$index]}"
  [[ -n "$service" ]] || continue
  CANDIDATE_ATTEMPTED[index]=1
  "$SYSTEMCTL" restart "$service" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
done
for socket in "${NEW_SOCKETS[@]}"; do
  [[ -n "$socket" ]] || continue
  "$SYSTEMCTL" enable --now "$socket" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
done
for index in "${!SOCKETS[@]}"; do
  [[ -n "${SOCKETS[$index]}" ]] || continue
  if [[ "${SOCKET_ACTIVE[$index]:-inactive}" == active ]]; then
    "$SYSTEMCTL" restart "${SOCKETS[$index]}" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
  fi
done
for index in 3 4; do
  service="${SERVICES[$index]}"
  [[ -n "$service" ]] || continue
  CANDIDATE_ATTEMPTED[index]=1
  "$SYSTEMCTL" restart "$service" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
done
for index in 5 6; do
  service="${SERVICES[$index]}"
  [[ -n "$service" ]] || continue
  CANDIDATE_ATTEMPTED[index]=1
  "$SYSTEMCTL" start "$service" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
done
for service in "${NEW_UNITS[@]}"; do
  [[ -n "$service" ]] || continue
  case "$service" in
    edutrack-ops-alert-verifier.service|edutrack-ops-alert-verifier-directory.service) continue ;;
  esac
  "$SYSTEMCTL" enable --now "$service" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
done
for service in "${REMOVED_UNITS[@]}"; do
  [[ -n "$service" ]] || continue
  case "$service" in
    edutrack-ops-alert-verifier.service|edutrack-ops-alert-verifier-directory.service)
      "$SYSTEMCTL" stop "$service" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
      ;;
    *) "$SYSTEMCTL" disable --now "$service" || rollback RELEASE_ACTIVATION_SERVICE_FAILED ;;
  esac
done
for socket in "${REMOVED_SOCKETS[@]}"; do
  [[ -n "$socket" ]] || continue
  "$SYSTEMCTL" disable --now "$socket" || rollback RELEASE_ACTIVATION_SERVICE_FAILED
done

if [[ "$FLOOR_ACTIVE" == 1 ]]; then
  # Second LIVE read right before reload: the flag may have turned on after the preflight.
  if ! freeze_gate; then rollback "$GATE_MESSAGE" "$GATE_CODE" 1; fi
  validate_fence_include "$TARGET_TOPOLOGY" || rollback FREEZE_INCLUDE_MISSING 4 1
fi
"$NGINX" -s reload || rollback RELEASE_NGINX_RELOAD_FAILED
if [[ "$FLOOR_ACTIVE" == 1 ]]; then
  validate_fence_include "$TARGET_TOPOLOGY" || rollback FREEZE_INCLUDE_MISSING 4
  if [[ "$TARGET_FLOOR" == 1 ]]; then
    write_freeze_fence_verification "$SHA" || rollback FREEZE_FENCE_STATE_WRITE_FAILED 4
  fi
fi
if ! cleanup_transaction 2>/dev/null; then
  artifact_basename="${transaction_directory##*/}"
  trap - EXIT
  printf 'RELEASE_ACTIVATION_CLEANUP_WARNING artifact=%s\n' "$artifact_basename"
  printf 'RELEASE_ACTIVATED release=%s sha=%s previous=%s cleanup_warning=transaction_snapshot_retained\n' "$SHA" "$SHA" "${previous##*/}"
  exit 0
fi
trap - EXIT
printf 'RELEASE_ACTIVATED release=%s sha=%s previous=%s\n' "$SHA" "$SHA" "${previous##*/}"
