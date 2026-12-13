#!/usr/bin/env bash
set -euo pipefail

# Internal CLI entrypoint. The host operator command is the separate edutrack-ops wrapper.
RUNNER_PATH="$(/usr/bin/readlink -f -- "${BASH_SOURCE[0]}")" || exit 127
RUNNER_DIRECTORY="${RUNNER_PATH%/*}"
RELEASE_ROOT="$(cd -P -- "$RUNNER_DIRECTORY/../../../.." && pwd)" || exit 127
CLI_ENTRY="$RELEASE_ROOT/apps/api/dist/apps/api/src/cli/ops.js"
[[ -f "$CLI_ENTRY" && ! -L "$CLI_ENTRY" ]] || exit 127
exec /usr/bin/node "$CLI_ENTRY" "$@"
