#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly CONFIG_DIRECTORY="${EDUTRACK_OPS_CONFIG_DIRECTORY:-/etc/edutrack-ops}"
readonly DEFAULT_SERVER_INGEST_URL='https://man.thienuy.edu.vn/api/v1/ingest/server'
readonly DEFAULT_BROWSER_INGEST_URL='https://man.thienuy.edu.vn/api/v1/ingest/browser'
readonly KEY_ID=edutrack-ops-runtime
readonly SECRET_REFERENCE=ops-telemetry-hmac
readonly SPOOL_ROOT=/var/lib/edutrack-ops/telemetry

fail() { printf '%s\n' "$1" >&2; exit 1; }

SERVER_INGEST_URL="${EDUTRACK_OPS_SERVER_INGEST_URL:-$DEFAULT_SERVER_INGEST_URL}"
BROWSER_INGEST_URL="${EDUTRACK_OPS_BROWSER_INGEST_URL:-$DEFAULT_BROWSER_INGEST_URL}"
DRY_RUN=false
if [[ "${EDUTRACK_OPS_TELEMETRY_DRY_RUN:-}" == 1 ]]; then
  DRY_RUN=true
fi
RELEASE=''

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-ingest-url)
      [[ $# -ge 2 && -n "${2:-}" ]] || fail OPS_TELEMETRY_USAGE_INVALID
      SERVER_INGEST_URL="$2"
      shift 2
      ;;
    --browser-ingest-url)
      [[ $# -ge 2 && -n "${2:-}" ]] || fail OPS_TELEMETRY_USAGE_INVALID
      BROWSER_INGEST_URL="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        [[ -z "$RELEASE" ]] || fail OPS_TELEMETRY_USAGE_INVALID
        RELEASE="$1"
        shift
      done
      ;;
    -*)
      fail OPS_TELEMETRY_USAGE_INVALID
      ;;
    *)
      [[ -z "$RELEASE" ]] || fail OPS_TELEMETRY_USAGE_INVALID
      RELEASE="$1"
      shift
      ;;
  esac
done

case "$SERVER_INGEST_URL" in
  'https://man.thienuy.edu.vn/api/v1/ingest/server'|'https://vps.thienuy.edu.vn/api/v1/ingest/server') ;;
  *) fail OPS_TELEMETRY_SERVER_INGEST_URL_INVALID ;;
esac

case "$BROWSER_INGEST_URL" in
  'https://man.thienuy.edu.vn/api/v1/ingest/browser'|'https://vps.thienuy.edu.vn/api/v1/ingest/browser') ;;
  *) fail OPS_TELEMETRY_BROWSER_INGEST_URL_INVALID ;;
esac

if [[ "${EDUTRACK_OPS_TELEMETRY_TEST_MODE:-}" == 1 ]]; then
  test_root="${EDUTRACK_OPS_TELEMETRY_TEST_ROOT:-}"
  [[ -d "$test_root" && ! -L "$test_root" ]] || fail OPS_TELEMETRY_TEST_ROOT_INVALID
  test_root="$(unset CDPATH; cd -P -- "$test_root" && pwd)" || fail OPS_TELEMETRY_TEST_ROOT_INVALID
  [[ "$(dirname -- "$test_root")" == /tmp && "${test_root##*/}" == edutrack-telemetry-env-test-* ]] ||
    fail OPS_TELEMETRY_TEST_ROOT_INVALID
  [[ "$CONFIG_DIRECTORY" == "$test_root/etc/edutrack-ops" ]] ||
    fail OPS_TELEMETRY_TEST_CONFIG_DIRECTORY_INVALID
  [[ "$RELEASE" == "$test_root/releases/"* ]] || fail OPS_TELEMETRY_TEST_RELEASE_INVALID
else
  [[ -z "${EDUTRACK_OPS_TELEMETRY_TEST_ROOT:-}" ]] || fail OPS_TELEMETRY_TEST_OVERRIDE_FORBIDDEN
  [[ "$(id -u)" == 0 ]] || fail OPS_TELEMETRY_ROOT_REQUIRED
fi
[[ -d "$CONFIG_DIRECTORY" && ! -L "$CONFIG_DIRECTORY" ]] || fail OPS_TELEMETRY_CONFIG_DIRECTORY_INVALID
[[ -n "$RELEASE" && -d "$RELEASE" && ! -L "$RELEASE" ]] || fail OPS_TELEMETRY_RELEASE_INVALID
[[ -f "$RELEASE/.release-source.json" && ! -L "$RELEASE/.release-source.json" ]] ||
  fail OPS_TELEMETRY_RELEASE_MARKER_ABSENT

readonly RELEASE_SHA="$(node -e '
const fs = require("node:fs");
try {
  const marker = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (
    Object.keys(marker).some((key) => !["gitSha", "treeSha", "manifestDigest"].includes(key)) ||
    !/^[0-9a-f]{40}$/.test(marker.gitSha) ||
    !/^[0-9a-f]{40}$/.test(marker.treeSha) ||
    !/^[0-9a-f]{64}$/.test(marker.manifestDigest)
  ) process.exit(1);
  process.stdout.write(marker.gitSha);
} catch { process.exit(1); }
' "$RELEASE/.release-source.json")" || fail OPS_TELEMETRY_RELEASE_MARKER_INVALID
[[ "${RELEASE##*/}" == "$RELEASE_SHA" ]] || fail OPS_TELEMETRY_RELEASE_ID_MISMATCH

temporary=''
cleanup() { [[ -z "$temporary" ]] || rm -f -- "$temporary"; }
trap cleanup EXIT

set_value() {
  local key="$1" value="$2"
  if grep -q "^${key}=" "$temporary"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$temporary"
  else
    printf '%s=%s\n' "$key" "$value" >> "$temporary"
  fi
}

key_diff_status() {
  local file="$1" key="$2" value="$3"
  awk -v key="$key" -v val="$value" '
    BEGIN { found = 0; match_val = 0 }
    index($0, key "=") == 1 {
      found = 1
      match_val = (substr($0, length(key) + 2) == val)
    }
    END {
      if (!found) exit 2
      if (!match_val) exit 1
      exit 0
    }
  ' "$file"
}

apply_entry() {
  local file_name="$1" path="$2" key="$3" value="$4" rc=0
  if [[ "$DRY_RUN" == true ]]; then
    key_diff_status "$path" "$key" "$value" || rc=$?
    case "$rc" in
      0) ;;
      1) printf 'DRY_RUN_DIFF file=%s action=update key=%s\n' "$file_name" "$key"; FILE_CHANGED=true ;;
      2) printf 'DRY_RUN_DIFF file=%s action=add key=%s\n' "$file_name" "$key"; FILE_CHANGED=true ;;
      *) fail OPS_TELEMETRY_DIFF_FAILED ;;
    esac
  else
    set_value "$key" "$value"
  fi
}

configure_environment() {
  local name="$1" hmac_file="${2:-}" path
  path="$CONFIG_DIRECTORY/$name"
  [[ -f "$path" && ! -L "$path" ]] || fail OPS_TELEMETRY_ENV_ABSENT
  FILE_CHANGED=false

  if [[ "$DRY_RUN" != true ]]; then
    temporary="${path}.tmp.$$"
    cp -p -- "$path" "$temporary"
  fi

  apply_entry "$name" "$path" OPS_TELEMETRY_ENABLED true
  apply_entry "$name" "$path" OPS_TELEMETRY_INGEST_URL "$SERVER_INGEST_URL"
  apply_entry "$name" "$path" OPS_TELEMETRY_KEY_ID "$KEY_ID"
  apply_entry "$name" "$path" OPS_TELEMETRY_HMAC_SECRET_REFERENCE "$SECRET_REFERENCE"
  if [[ -n "$hmac_file" ]]; then
    apply_entry "$name" "$path" OPS_TELEMETRY_HMAC_FILE "$hmac_file"
  fi
  apply_entry "$name" "$path" OPS_TELEMETRY_RELEASE "$RELEASE_SHA"
  apply_entry "$name" "$path" OPS_TELEMETRY_SPOOL_ROOT "$SPOOL_ROOT"
  apply_entry "$name" "$path" OPS_TELEMETRY_SPOOL_DIRECTORY "$SPOOL_ROOT"
  if [[ "$name" == collector.env ]]; then
    apply_entry "$name" "$path" OPS_PM2_ERROR_LOG_PATH /srv/edutrack/shared/logs/app-error.log
  fi
  if [[ "$name" == web.env ]]; then
    apply_entry "$name" "$path" VITE_OPS_BROWSER_TELEMETRY_ENABLED true
    apply_entry "$name" "$path" VITE_OPS_BROWSER_INGEST_URL "$BROWSER_INGEST_URL"
    apply_entry "$name" "$path" VITE_OPS_BROWSER_PROJECT_KEY ops-web-public-key
    apply_entry "$name" "$path" VITE_APP_RELEASE_SHA "$RELEASE_SHA"
  fi

  if [[ "$DRY_RUN" == true ]]; then
    if [[ "$FILE_CHANGED" == false ]]; then
      printf 'DRY_RUN_DIFF file=%s action=unchanged\n' "$name"
    fi
  else
    mv -T -- "$temporary" "$path"
    temporary=''
  fi
}

if [[ "$DRY_RUN" == true ]]; then
  printf 'DRY_RUN_PLAN release=%s server_ingest_url=%s browser_ingest_url=%s\n' \
    "$RELEASE_SHA" "$SERVER_INGEST_URL" "$BROWSER_INGEST_URL"
fi

configure_environment api.env
configure_environment web.env /run/credentials/edutrack-ops-web.service/ops-telemetry-hmac
configure_environment collector.env /run/credentials/edutrack-ops-collector.service/ops-telemetry-hmac
configure_environment config-agent.env /run/credentials/ops-config-agent.service/ops-telemetry-hmac
configure_environment sql-worker.env /run/credentials/edutrack-ops-sql-worker.service/ops-telemetry-hmac

if [[ "$DRY_RUN" == true ]]; then
  printf 'OPS_TELEMETRY_ENV_DRY_RUN release=%s\n' "$RELEASE_SHA"
else
  printf 'OPS_TELEMETRY_ENV_CONFIGURED release=%s\n' "$RELEASE_SHA"
fi
