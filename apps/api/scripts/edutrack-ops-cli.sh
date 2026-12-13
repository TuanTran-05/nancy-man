#!/usr/bin/env bash
set -euo pipefail

# Internal CLI entrypoint. The host operator command is the separate edutrack-ops wrapper.
exec /usr/bin/node /srv/edutrack-ops/current/apps/api/dist/apps/api/src/cli/ops.js "$@"
