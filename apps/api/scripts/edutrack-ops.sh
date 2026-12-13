#!/usr/bin/env bash
set -euo pipefail
umask 077

TEST_TMP_DIRECTORY=/tmp
TEST_MODE="${EDUTRACK_OPS_CLI_TEST_MODE:-}"

fail() { printf '%s\n' "$1" >&2; exit "${2:-1}"; }

SCRIPT_PATH="$(/usr/bin/readlink -f -- "${BASH_SOURCE[0]}")" || fail OPS_CLI_SCRIPT_PATH_INVALID
SCRIPT_DIRECTORY="${SCRIPT_PATH%/*}"
POLICY_FILE="$SCRIPT_DIRECTORY/edutrack-ops-test-mode-policy.sh"
[[ -f "$POLICY_FILE" && ! -L "$POLICY_FILE" ]] || fail OPS_CLI_POLICY_FILE_ABSENT
source "$POLICY_FILE"

if [[ -n "$TEST_MODE" ]]; then
  ops_cli_test_mode_allowed "$TEST_MODE" "$EUID" || fail OPS_CLI_TEST_MODE_FORBIDDEN
fi

test_root() {
  local candidate resolved parent
  [[ "$TEST_MODE" == '1' ]] || fail OPS_CLI_TEST_MODE_REQUIRED
  candidate="${EDUTRACK_OPS_CLI_TEST_ROOT:-}"
  [[ -d "$candidate" && ! -L "$candidate" ]] || fail OPS_CLI_TEST_ROOT_INVALID
  resolved="$(unset CDPATH; cd -P -- "$candidate" && pwd)" || fail OPS_CLI_TEST_ROOT_INVALID
  parent="$(dirname -- "$resolved")"
  [[ "$parent" == "$TEST_TMP_DIRECTORY" && "${resolved##*/}" == edutrack-ops-cli-test-* ]] || fail OPS_CLI_TEST_ROOT_INVALID
  [[ -d "$resolved/current" && ! -L "$resolved/current" ]] || fail OPS_CLI_TEST_ROOT_INVALID
  printf '%s\n' "$resolved"
}

test_command() {
  local candidate="$1" resolved
  [[ -n "$candidate" && -f "$candidate" && -x "$candidate" && ! -L "$candidate" ]] || return 1
  resolved="$(readlink -f -- "$candidate" 2>/dev/null)" || return 1
  [[ "$resolved" == "$TEST_ROOT"/* && -f "$resolved" && -x "$resolved" ]] || return 1
  printf '%s\n' "$resolved"
}

if [[ "$TEST_MODE" == '1' ]]; then
  TEST_ROOT="$(test_root)" || exit 1
  readonly TEST_ROOT
  SYSTEMD_RUN="$(test_command "${EDUTRACK_OPS_CLI_TEST_SYSTEMD_RUN:-}")" || fail OPS_CLI_TEST_SYSTEMD_RUN_INVALID
  readonly SYSTEMD_RUN
  readonly API_ENV_FILE="$TEST_ROOT/installed/etc/edutrack-ops/api.env"
  readonly CREDENTIAL_DIRECTORY="$TEST_ROOT/installed/etc/edutrack-ops/credentials"
  readonly WORKING_DIRECTORY="$TEST_ROOT/current"
  readonly CLI="$TEST_ROOT/current/apps/api/dist/bin/edutrack-ops-cli"
  [[ -z "${EDUTRACK_OPS_CLI_TEST_TTY:-}" || "${EDUTRACK_OPS_CLI_TEST_TTY}" == 1 ]] || fail OPS_CLI_TEST_TTY_INVALID
else
  [[ -z "${EDUTRACK_OPS_CLI_TEST_MODE:-}${EDUTRACK_OPS_CLI_TEST_ROOT:-}${EDUTRACK_OPS_CLI_TEST_SYSTEMD_RUN:-}${EDUTRACK_OPS_CLI_TEST_TTY:-}" ]] || fail OPS_CLI_TEST_OVERRIDE_FORBIDDEN
  [[ "$EUID" == 0 ]] || fail OPS_CLI_ROOT_REQUIRED
  [[ -x /usr/bin/systemd-run && -f /usr/bin/systemd-run ]] || fail OPS_CLI_SYSTEMD_RUN_ABSENT
  readonly SYSTEMD_RUN=/usr/bin/systemd-run
  readonly API_ENV_FILE=/etc/edutrack-ops/api.env
  readonly CREDENTIAL_DIRECTORY=/etc/edutrack-ops/credentials
  readonly WORKING_DIRECTORY=/srv/edutrack-ops/current
  readonly CLI=/srv/edutrack-ops/current/apps/api/dist/bin/edutrack-ops-cli
fi

[[ -f "$API_ENV_FILE" && ! -L "$API_ENV_FILE" ]] || fail OPS_CLI_API_ENV_ABSENT
[[ -d "$CREDENTIAL_DIRECTORY" && ! -L "$CREDENTIAL_DIRECTORY" ]] || fail OPS_CLI_CREDENTIAL_DIRECTORY_ABSENT
[[ -f "$CLI" && -x "$CLI" && ! -L "$CLI" ]] || fail OPS_CLI_BINARY_ABSENT
[[ "$#" -gt 0 ]] || fail OPS_CLI_USAGE 2

declare -a CREDENTIALS=() ENVIRONMENT_OVERRIDES=()
COMMAND_LABEL=''
USE_PTY=0
NEEDS_FREEZE_WRITE=0

case "$1" in
  flags)
    [[ "$#" -ge 2 ]] || fail OPS_CLI_USAGE 2
    case "$2" in list|set) ;; *) fail OPS_CLI_COMMAND_UNSUPPORTED 2 ;; esac
    COMMAND_LABEL=flags
    CREDENTIALS=(ops-database-url)
    ;;
  freeze)
    [[ "$#" -ge 2 ]] || fail OPS_CLI_USAGE 2
    case "$2" in
      status)
        COMMAND_LABEL=freeze-status
        CREDENTIALS=(ops-database-url platform-verifier-database-url)
        ENVIRONMENT_OVERRIDES=(OPS_FREEZE_VERIFIER_URL_REFERENCE=platform-verifier-database-url)
        ;;
      on|off)
        COMMAND_LABEL="freeze-$2"
        NEEDS_FREEZE_WRITE=1
        CREDENTIALS=(ops-database-url platform-verifier-database-url ops-freeze-operator-url)
        ENVIRONMENT_OVERRIDES=(
          OPS_FREEZE_VERIFIER_URL_REFERENCE=platform-verifier-database-url
          OPS_FREEZE_OPERATOR_URL_REFERENCE=ops-freeze-operator-url
        )
        ;;
      wait-drain)
        COMMAND_LABEL=freeze-wait-drain
        CREDENTIALS=(ops-database-url platform-verifier-database-url ops-legacy-monitoring-hmac)
        ENVIRONMENT_OVERRIDES=(OPS_FREEZE_VERIFIER_URL_REFERENCE=platform-verifier-database-url)
        ;;
      reconcile)
        COMMAND_LABEL=freeze-reconcile
        CREDENTIALS=(ops-database-url)
        ;;
      *) fail OPS_CLI_COMMAND_UNSUPPORTED 2 ;;
    esac
    ;;
  status)
    [[ "$#" -eq 1 || ( "$#" -eq 2 && "$2" == --protocol ) ]] || fail OPS_CLI_USAGE 2
    COMMAND_LABEL=status
    CREDENTIALS=(ops-database-url ops-legacy-monitoring-hmac)
    ;;
  totp-enroll|totp-reset|totp-rotate)
    [[ "$#" -eq 3 && "$2" == --auth-uid && -n "$3" ]] || fail OPS_CLI_USAGE 2
    if [[ "$TEST_MODE" == 1 && "${EDUTRACK_OPS_CLI_TEST_TTY:-}" == 1 ]]; then
      :
    elif [[ ! -t 0 || ! -t 1 || ! -t 2 ]]; then
      fail TOTP_TTY_REQUIRED 2
    fi
    COMMAND_LABEL="$1"
    USE_PTY=1
    CREDENTIALS=(ops-database-url ops-mfa-encryption-key ops-platform-totp-enroller-database-url)
    ENVIRONMENT_OVERRIDES=(OPS_PLATFORM_TOTP_ENROLLER_DATABASE_URL_REFERENCE=ops-platform-totp-enroller-database-url)
    ;;
  *) fail OPS_CLI_COMMAND_UNSUPPORTED 2 ;;
esac

readonly UNIT="edutrack-ops-cli-${COMMAND_LABEL}-${BASHPID}"
ENVIRONMENT_OVERRIDES=("OPS_SECRET_DIRECTORY=%d" "${ENVIRONMENT_OVERRIDES[@]}")
if [[ "${SUDO_USER:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$ ]]; then
  ENVIRONMENT_OVERRIDES+=("SUDO_USER=$SUDO_USER")
fi
declare -a SYSTEMD_ARGS=(
  --quiet
  --wait
  --collect
  --service-type=oneshot
  "--unit=$UNIT"
  --uid=edutrack-ops-api
  --gid=edutrack-ops-api
  "--working-directory=$WORKING_DIRECTORY"
  "--property=EnvironmentFile=$API_ENV_FILE"
  '--property=SupplementaryGroups=edutrack-config-api edutrack-ops-sql'
  --property=TimeoutStartSec=300s
  --property=TimeoutStopSec=5s
  --property=NoNewPrivileges=yes
  --property=PrivateTmp=yes
  --property=ProtectHome=yes
  --property=ProtectSystem=strict
  '--property=RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6'
)
if [[ "$USE_PTY" == 1 ]]; then
  SYSTEMD_ARGS+=(--pty)
else
  SYSTEMD_ARGS+=(--pipe)
fi
if [[ "$NEEDS_FREEZE_WRITE" == 1 ]]; then
  SYSTEMD_ARGS+=(--property=ReadWritePaths=/run/edutrack-ops)
fi
SYSTEMD_ARGS+=("--property=Environment=${ENVIRONMENT_OVERRIDES[*]}")
for credential in "${CREDENTIALS[@]}"; do
  SYSTEMD_ARGS+=("--property=LoadCredential=$credential:$CREDENTIAL_DIRECTORY/$credential")
done

if [[ "$TEST_MODE" == 1 ]]; then
  exec env -i PATH=/usr/bin:/bin "EDUTRACK_OPS_CLI_TEST_ROOT=$TEST_ROOT" "$SYSTEMD_RUN" "${SYSTEMD_ARGS[@]}" "$CLI" "$@"
fi
exec env -i PATH=/usr/bin:/bin "$SYSTEMD_RUN" "${SYSTEMD_ARGS[@]}" "$CLI" "$@"
