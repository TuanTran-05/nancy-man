#!/usr/bin/env bash
set -euo pipefail

# Host operator CLI (run as: sudo -u edutrack-ops-api edutrack-ops <command> ...).
exec /usr/bin/node /srv/edutrack-ops/current/apps/api/dist/apps/api/src/cli/ops.js "$@"
