# Runbook: global write freeze (OM-19b)

The authoritative flag is `system_write_freeze` in the business DB (`ops_bridge.read_freeze()`).
Platform stops writing within ~2 s; the legacy Ops writers (issue/incident/monitoring/Zalo link,
config apply) refuse with `503 GLOBAL_WRITE_FREEZE`. Privileged in-flight writers are counted in
`ops_privileged_reservations` (migration 0029).

## Freeze

```
sudo -u edutrack-ops-api edutrack-ops freeze on --reason "<why>" --database-url-file <admin-dsn-file>
sudo -u edutrack-ops-api edutrack-ops freeze wait-drain --timeout 300   # exit 0 = safe to proceed
```

`freeze on|off` takes `flock /run/edutrack-ops/activate.lock` (shared with release activation; busy => exit 3)
and records the mark `T` (taken BEFORE the update) in `/run/edutrack-ops/freeze-last-on`.
`wait-drain` returns 0 only when ALL hold: the flag is still on, `countActivePrivileged()=0` (stale and
ambiguous reservations still block), ops-web `freeze-drain` reports `state=on`, `since >= T` (this very
ON period) and `inflight=0`. An unreachable ops-web means "not drained".
If you run `freeze off` then `freeze on` within ~1 s, ops-web may keep the older `since` and
`wait-drain` will time out: wait 2 s between off and on and run it again.

## Inspect / unblock

```
edutrack-ops freeze status            # freeze=on|off|unknown, active=N, one line per reservation (stale / ambiguous)
edutrack-ops freeze status --live     # prints on|off from read_freeze(); unreadable => exit 5 (used by activate)
edutrack-ops freeze reconcile --id <uuid> --reason "<text>"   # closes a reservation (audited)
```

An `ambiguous` reservation (config apply whose outcome is unknown: timeout/disconnect after the request
was written, even if the change is marked ROLLBACK_FAILED) is closed ONLY with `freeze reconcile`, after
you confirmed the agent/worker stopped the run (`journalctl -u edutrack-ops-config-agent` / `-sql-worker`
shows the run finished, or the unit restarted). `dispatch_failed` is automatic and only when the connect
failed before any byte was written.

## Rollback floor

This release (OM-19b) is the Ops rollback floor for the freeze gate: do not roll Ops back below it while a
freeze may be needed. Fence nginx is only for rolling back below the floor.
