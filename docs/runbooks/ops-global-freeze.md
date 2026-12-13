# Ops global write freeze

Use the global freeze before a rollback or incident response that must stop application writes. The host CLI serializes freeze changes with release activation at `/run/edutrack-ops/activate.lock`.

## Enable and drain

Run the commands through the root-owned `edutrack-ops` host wrapper. It starts a transient systemd service as `edutrack-ops-api`, loads the configured environment and credential references, and keeps credential values out of command arguments and the caller environment. The freeze write credential is resolved from `OPS_FREEZE_OPERATOR_URL_REFERENCE`; never place a database URL in command arguments or a shell environment.

```text
sudo edutrack-ops freeze on --reason "<short incident or maintenance reason>"
sudo edutrack-ops freeze wait-drain --timeout 300
sudo edutrack-ops freeze status
```

`freeze on` creates `/run/edutrack-ops/freeze-edge` before it calls `ops_bridge.set_system_freeze`. If the result is ambiguous, the edge marker stays present; check `freeze status --live` and keep the fence until the DB flag and Nginx state are known. Do not treat an error response as proof that the DB flag stayed off.

`wait-drain` succeeds only after the DB flag is on, all durable Ops reservations are closed, ops-web has observed this exact ON generation, and its Zalo link writer count is zero. A timeout or an ambiguous reservation keeps the freeze in place. Reconcile a reservation only after an operator has verified the matching `runId` or `executionId` cannot still perform a side effect.

The freeze blocks mutable Ops workflows, including Zalo link creation and link completion. It leaves reads available, keeps exact ingest and release metadata producer routes available, and does not stop the outbound alert sender. The webhook returns a safe HTTP 200 while frozen so Zalo does not retry a link event indefinitely.

Config Agent and SQL worker check their open reservation through the Ops API's authenticated Unix verifier sockets under `/run/edutrack-ops-api/`. The API uses its existing database pool and each worker's existing HMAC key; no worker receives a database or freeze-write credential. A missing, closed, unreadable, or timed-out reservation is denied before a worker side effect. The query uses `ops_privileged_reservations` from migration `0029`; if that relation is absent in an environment, keep mutations unavailable and hand the schema gap to OM-37 rather than creating a parallel table here.

## Roll back and verify

Use the normal release activation command only after the freeze is on and drained. Activation verifies the active release floor, the external `/etc/nginx/edutrack-freeze.d/*.conf` include, and effective Nginx configuration before each reload. It verifies again after reload.

The freeze guard is installed outside release snapshots at `/etc/nginx/edutrack-freeze.d/00-global-freeze.conf`. It is included by both the Ops `man` vhost and the Platform `vps` vhost. Activation never copies over or removes the guard, the edge marker, `freeze-state`, `freeze-last-on`, or the fence verification record.

Before restoring an older Nginx snapshot, activation checks the restored proxy blocks and runs an isolated Nginx config check. If a restored snapshot lacks the freeze include, activation does not reload it. Keep the DB flag and edge marker on, restore a compatible config, and verify the effective config before trying again. Never lower the active OM-28 sender compatibility floor as part of freeze recovery.

After rollback, verify the application health checks, release identity, listener state, producer ingestion, and outbound alert delivery. Keep the freeze on if any check is unknown or fails.

## Unfreeze

Unfreeze only after recovery is verified and no privileged reservation is open:

```text
sudo edutrack-ops freeze off --reason "<recovery verified>"
sudo edutrack-ops freeze status --live
```

The CLI requires a release at the freeze compatibility floor, a verified external guard, and zero reservations before it calls `ops_bridge.set_system_freeze(false, ...)`. It removes the edge marker only after the DB write succeeds. If the DB response or marker cleanup is ambiguous, leave the fence in place and verify state before retrying.

Do not edit the Platform shared environment or restart PM2 to change this state. Do not issue a direct `UPDATE` against `system_write_freeze`; the broker verifier remains read-only, and only the dedicated host `ops_freeze_operator` credential calls PM-C.
