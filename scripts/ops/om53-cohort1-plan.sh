#!/usr/bin/env bash
set -euo pipefail

# OM-53 Cohort 1 operator plan printer (READ-ONLY — NEVER mutates host/env/systemd).
# Prints step-by-step instructions for claude-man / TL to convert into a reviewed sudo script.

RELEASE_SHA='<ACTIVE_OPS_RELEASE_SHA>'
TARGET_SERVER_URL='https://vps.thienuy.edu.vn/api/v1/ingest/server'
ROLLBACK_SERVER_URL='https://man.thienuy.edu.vn/api/v1/ingest/server'
BROWSER_PINNED_URL='https://man.thienuy.edu.vn/api/v1/ingest/browser'

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release)
      [[ $# -ge 2 && -n "${2:-}" ]] || { printf 'OM53_COHORT1_USAGE_INVALID\n' >&2; exit 2; }
      RELEASE_SHA="$2"
      shift 2
      ;;
    *)
      printf 'OM53_COHORT1_USAGE_INVALID\n' >&2
      exit 2
      ;;
  esac
done

cat <<EOF
# ==============================================================================
# OM-53 Cohort 1 Operator Plan (O1-O8 server runtime -> vps; O9 browser stays man)
# READ-ONLY PLAN — convert to reviewed root-owned script in /root/ before sudo.
# Release SHA: ${RELEASE_SHA}
# ==============================================================================

## 0. Guardrails (F-01 / H1-H2)
# - ONLY change OPS_TELEMETRY_INGEST_URL=${TARGET_SERVER_URL}
# - KEEP VITE_OPS_BROWSER_INGEST_URL=${BROWSER_PINNED_URL} in /etc/edutrack-ops/web.env
# - Do NOT rebuild/activate apps/web in Cohort 1 (O9 browser moves in Cohort 3c).
# - Never print secret values from /etc/edutrack-ops/*.env.

## 1. Root-only backup snapshot before editing (umask 077)
umask 077
BACKUP_DIR="/root/om53-cohort1-backup-\$(date +%Y%m%d-%H%M%S)"
install -d -o root -g root -m 0700 "\${BACKUP_DIR}"
for env_name in config-agent.env sql-worker.env collector.env web.env api.env; do
  cp -p "/etc/edutrack-ops/\${env_name}" "\${BACKUP_DIR}/\${env_name}"
done

## 2. Optional dry-run diff (variable names only, zero secrets)
/srv/edutrack-ops/current/deploy/ops/scripts/configure-telemetry-environment.sh \\
  --dry-run \\
  --server-ingest-url "${TARGET_SERVER_URL}" \\
  --browser-ingest-url "${BROWSER_PINNED_URL}" \\
  "/srv/edutrack-ops/releases/${RELEASE_SHA}"

## 3. Update the 5 env files & restart each unit (low-impact -> core order)

# Step 3a: /etc/edutrack-ops/config-agent.env (O6)
sed -i 's|^OPS_TELEMETRY_INGEST_URL=.*|OPS_TELEMETRY_INGEST_URL=${TARGET_SERVER_URL}|' /etc/edutrack-ops/config-agent.env
systemctl restart ops-config-agent.service
systemctl is-active --quiet ops-config-agent.service
# (ops-config-agent-cleanup.service picks up config-agent.env on next daily timer)

# Step 3b: /etc/edutrack-ops/sql-worker.env (O7)
sed -i 's|^OPS_TELEMETRY_INGEST_URL=.*|OPS_TELEMETRY_INGEST_URL=${TARGET_SERVER_URL}|' /etc/edutrack-ops/sql-worker.env
systemctl restart edutrack-ops-sql-worker.service
systemctl is-active --quiet edutrack-ops-sql-worker.service

# Step 3c: /etc/edutrack-ops/collector.env (O5)
sed -i 's|^OPS_TELEMETRY_INGEST_URL=.*|OPS_TELEMETRY_INGEST_URL=${TARGET_SERVER_URL}|' /etc/edutrack-ops/collector.env
systemctl restart edutrack-ops-collector.service
systemctl is-active --quiet edutrack-ops-collector.service

# Step 3d: /etc/edutrack-ops/web.env (O4 server runtime ONLY; verify O9 browser stays man)
sed -i 's|^OPS_TELEMETRY_INGEST_URL=.*|OPS_TELEMETRY_INGEST_URL=${TARGET_SERVER_URL}|' /etc/edutrack-ops/web.env
grep -Fxq 'VITE_OPS_BROWSER_INGEST_URL=${BROWSER_PINNED_URL}' /etc/edutrack-ops/web.env
systemctl restart edutrack-ops-web.service
systemctl is-active --quiet edutrack-ops-web.service

# Step 3e: /etc/edutrack-ops/api.env (O1, O2, O3, O8 CLI)
sed -i 's|^OPS_TELEMETRY_INGEST_URL=.*|OPS_TELEMETRY_INGEST_URL=${TARGET_SERVER_URL}|' /etc/edutrack-ops/api.env
systemctl restart edutrack-ops-api.service
systemctl restart edutrack-ops-processor.service
systemctl restart edutrack-ops-notifier.service
systemctl is-active --quiet edutrack-ops-api.service
systemctl is-active --quiet edutrack-ops-processor.service
systemctl is-active --quiet edutrack-ops-notifier.service

## 4. Health & Canary Verification (H1, H2, and server provenances O1-O8)
curl --fail --silent -H 'Accept: application/json' http://127.0.0.1:3100/healthz >/dev/null
curl --fail --silent --max-redirs 0 https://vps.thienuy.edu.vn/api/v1/health >/dev/null

for svc in edutrack-ops-config-agent edutrack-ops-sql-worker edutrack-ops-collector edutrack-ops-web edutrack-ops-api edutrack-ops-processor edutrack-ops-notifier; do
  systemd-run --quiet --wait --pipe --collect --service-type=exec \\
    --unit="om53-cohort1-canary-\${svc}" \\
    --uid=edutrack-ops-api --gid=edutrack-ops-api \\
    --working-directory="/srv/edutrack-ops/releases/${RELEASE_SHA}" \\
    --property="EnvironmentFile=/etc/edutrack-ops/api.env" \\
    --property="LoadCredential=ops-database-url:/etc/edutrack-ops/credentials/ops-database-url" \\
    --property="LoadCredential=ops-telemetry-hmac:/etc/edutrack-ops/credentials/ops-telemetry-hmac" \\
    --property="ReadWritePaths=/var/lib/edutrack-ops/telemetry/telemetry-canary" \\
    /usr/bin/node /srv/edutrack-ops/releases/${RELEASE_SHA}/apps/api/dist/apps/api/src/cli/telemetry-canary.js \\
    --server "\${svc}" --endpoint "${TARGET_SERVER_URL}"
done

## 5. Rollback (Cohort 1 independent — restores server runtime to man; leaves O9 untouched)
for env_name in config-agent.env sql-worker.env collector.env web.env api.env; do
  sed -i 's|^OPS_TELEMETRY_INGEST_URL=.*|OPS_TELEMETRY_INGEST_URL=${ROLLBACK_SERVER_URL}|' "/etc/edutrack-ops/\${env_name}"
done
grep -Fxq 'VITE_OPS_BROWSER_INGEST_URL=${BROWSER_PINNED_URL}' /etc/edutrack-ops/web.env
systemctl restart ops-config-agent.service
systemctl restart edutrack-ops-sql-worker.service
systemctl restart edutrack-ops-collector.service
systemctl restart edutrack-ops-web.service
systemctl restart edutrack-ops-api.service
systemctl restart edutrack-ops-processor.service
systemctl restart edutrack-ops-notifier.service
curl --fail --silent -H 'Accept: application/json' http://127.0.0.1:3100/healthz >/dev/null
EOF
