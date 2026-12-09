# `edutrack-ops status` — diagnosis when PM2 (the application) is stopped

Use this when the Platform app or `man.thienuy.edu.vn` does not answer and you need to know what
Ops still sees. It does not depend on PM2: it runs under the Ops service UID, reads the Ops
PostgreSQL and the loopback ops-web monitor, and prints aggregates and safe codes only (monitor
names and states, issue id/severity/code/time). It never prints log messages, stack traces,
connection strings or credentials, and `--help` shows no environment values.

## Run it

    sudo -u edutrack-ops-api edutrack-ops status
    sudo -u edutrack-ops-api edutrack-ops status --protocol

Deadline: 5 seconds in total. At most 10 recent unresolved issues are listed.

Exit codes: `0` everything readable; `2` something is degraded (or bad arguments). Output always
ends with `degraded: <code>` lines for what could not be read; the rest is still printed.

| degraded code | meaning | next step |
|---|---|---|
| `database_unavailable` | Ops PostgreSQL could not be queried | check the Ops DB service and `journalctl -u` for the Ops API; the monitor part is still shown |
| `overview_unavailable` | ops-web monitor unreachable, credential missing, or an empty/invalid answer | check `edutrack-ops-web` is running on 127.0.0.1:3101 |
| `deadline_exceeded` | the 5 s budget ran out | retry once; if it repeats, treat the slow source as down |
| `runtime_unavailable` | configuration or credential references could not be loaded | check the service environment and the credentials directory |
| `protocol_stats_unavailable` / `_malformed` / `_empty` | `--protocol` numbers could not be read | never read as "zero calls"; do not pass the OM-54 gate on this output |

## `status --protocol`

Prints one line per day, route and protocol version (`2026-11-19 /internal/v1/monitoring/overview v1 3`)
from the v2-only `GET /internal/v1/monitoring/protocol-stats`. It is evidence for the OM-54 gate
(v1 calls must be 0). Missing, empty or malformed data exits 2 with a degraded code instead of a
table of zeros.

## Alert links

Collector/failsafe Zalo alerts end with the same SSH instruction. If the ops-web environment sets
`OPS_CONSOLE_URL` to an `https://vps.thienuy.edu.vn/...` URL (exact host, no credentials, port,
query or fragment) the alert also carries that console link; any other value is ignored and only the
SSH instruction is sent. Re-check the link after any console endpoint move (OM-51).

## Smoke (staging)

With the PM2 fixture stopped: `sudo -u edutrack-ops-api edutrack-ops status` must show the monitors
and recent issues, or a `degraded:` line. Rollback is only the CLI and the alert text; the collector
keeps sending.
