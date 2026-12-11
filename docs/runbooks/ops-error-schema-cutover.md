# Ops error schema cutover and rollback

This procedure switches the error store between schema generation 1 (monthly legacy tables) and
generation 2 (daily tables). The gate is `ops_schema_generation`; every admission transaction holds
the shared advisory lock until commit. Closing the gate takes the matching exclusive lock and waits
for admitted writes to finish. An epoch change invalidates every processor or notifier that started
under the previous generation.

## Preconditions

- Run only in the approved maintenance window, outside the Ops backup window. Use the measured
  preflight duration; cancel if the operation is forecast to exceed 10 minutes.
- All Ops API writers on `:3100` and `:3102`, the processor daemon, and the notifier must run a
  release that reads and enforces the generation fence. The processor and notifier read the open
  generation at startup and must restart after any epoch change.
- Pause release publishing using the Platform OM-27f publisher job control before closing admission.
  OM-27f retries 503 and transport timeouts while retaining source maps; it does not expose an
  in-process pause API. Resume publishing only after the selected generation is open and verified.
- Stop or pause alert sending. Reconcile each in-flight attempt against its durable receipt; mark
  timeouts with an unknown delivery result as ambiguous. Do not retry ambiguous sends blindly.
- The notifier runtime in this release only schedules outbox rows; provider dispatch and durable
  receipt/ambiguous state are owned by OM-28. Do not cut over until an OM-28-capable sender is
  deployed and paused, or verified absent with no in-flight provider calls.
- Confirm the source spool has room for the full pause window and preserve its last durable ACK.
  Keep retention purge OFF.

## Forward cutover

1. Read and record the authoritative `{schema_version, epoch}`. Confirm it is open and all writers
   report the same epoch. If any process is stale, restart it before proceeding.
2. Call `closeErrorAdmission({database, expectedEpoch})`. The call takes the exclusive advisory lock;
   it must not return while an admitted ingest or claim transaction is held open. New ingest is
   rejected before any idempotency, envelope, or processing row is written and receives HTTP 503
   with `Retry-After: 1`. New processor claims stop. A processor may finish or release an existing
   claim with its exact claim token while the gate remains closed, provided its startup epoch still
   matches. The exclusive activation lock waits for those completion transactions too.
3. Drain all `claimed` rows in both processing tables. Reconcile alert attempts and receipts until
   no send is in flight or unaccounted. Do not take the watermark while a claim or send can still
   change state.
4. Capture the final watermark for the closed epoch. Run the OM-27b legacy-to-daily delta through
   that watermark, then run OM-27c parity in both directions as required by the release checklist.
   Require `ok: true` and zero missing, unexpected, state, and hash mismatches.
5. Call `activateErrorSchema` with `nextVersion: 2`, the matching parity result, and a watermark
   whose epoch equals `expectedEpoch`. The function rechecks the fence, parity shape, and both
   processing tables for outstanding claims. In one transaction it selects schema 2, increments
   the epoch, and opens admission. If it fails, the old generation remains closed and authoritative.
6. Restart processor and notifier processes so they pin the new epoch. Verify a fresh ingest writes
   to the selected daily tables, the processor completes it, parity remains clean, and ACK/spool
   cursors still match. Then resume alert sending and release publishing.

## Cancel before activation

If the 10-minute budget is exceeded or a precondition fails, keep the current schema authoritative.
While admission is closed, drain claims and complete a final delta/parity check against the current
schema. Reopen through `activateErrorSchema` with the same `nextVersion` as the authoritative
schema and the current watermark. This still increments the epoch, so restart all fenced daemons
before resuming writers. If parity cannot be proven, leave admission closed and escalate; do not
guess or open the gate.

## Rollback before retention purge

1. Pause publish and alert sending again, close admission at the current epoch, and drain both
   processing tables and every in-flight send/receipt.
2. If schema 1 is authoritative, use `nextVersion: 1`. Copy the schema 2 delta back to legacy before
   opening legacy. Run daily-to-legacy parity at the closed-epoch watermark and require all counters
   to be zero.
3. Activate schema 1 with the matching watermark. The epoch increments before admission reopens;
   restart all processes. An old binary that started under the previous epoch remains fenced even
   when it supports schema 1.
4. Verify ACK, source spool, processing state, receipts, and parity before resuming senders. Keep
   both table families and purge OFF for at least seven days after the switch.

Never restore the whole Ops database to undo a schema selection. If rollback parity or provenance
cannot be established, keep admission closed and use a reviewed forward repair.
