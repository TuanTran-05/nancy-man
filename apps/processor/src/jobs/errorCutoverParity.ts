import { performance } from 'node:perf_hooks';

import type {
  OpsRuntimeDatabase,
  OpsTransaction
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import {
  envelopeColumns,
  eventColumns,
  legacySources,
  processingColumns,
  sides,
  type BackfillDirection,
  type StreamName
} from './errorBackfill.js';

// OM-27c: read-only parity check between the legacy monthly tables and the V2 daily tables, run
// before the cutover and again after the final delta (OM-27d decides what to do with the answer).
// It returns counters only, never payloads or row contents. Anything it cannot verify (timeout,
// lock wait, missing target partitions) is reported as NOT ok: it never guesses "equal".

export type ErrorWatermark = {
  /** Decimal `ops_schema_generation.epoch` observed when this comparison window was captured. */
  epoch: string;
  /** Inclusive upper bound (ISO UTC) of the envelope window, on the source side's timestamp. */
  envelopesThrough: string;
  /** Inclusive upper bound (ISO UTC) of the occurrence (error event) window. */
  occurrencesThrough: string;
  capturedAt: string;
};

export type ParityInput = {
  database: OpsRuntimeDatabase;
  watermark: ErrorWatermark;
  direction: BackfillDirection;
  /** Optional inclusive lower bound (ISO UTC); default = whole history. */
  from?: string;
  /** Statement budget for the whole check; default 30 s. */
  timeoutMs?: number;
};

export type ParityResult = {
  ok: boolean;
  /** Source rows (or ACKed dedup keys) with no counterpart on the target side. */
  missing: number;
  /** Target rows with no counterpart on the source side. */
  unexpected: number;
  /** Generation, processing/claim, dead-letter, issue and outbox state inconsistencies. */
  stateMismatch: number;
  /** Matched rows whose shared columns differ (per-row md5; no payload is returned). */
  hashMismatch: number;
};

class ParityError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'ParityError';
  }
}

const isoUtc = (value: string) =>
  /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(value) && Number.isFinite(Date.parse(value));
const defaultFrom = '2000-01-01T00:00:00.000Z';
const defaultTimeoutMs = 30_000;

function validate(input: ParityInput): { from: string; timeoutMs: number } {
  const { watermark } = input;
  const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
  const from = input.from ?? defaultFrom;
  if (
    (input.direction !== 'legacy-to-daily' && input.direction !== 'daily-to-legacy') ||
    typeof watermark?.epoch !== 'string' ||
    !/^[1-9][0-9]{0,18}$/u.test(watermark.epoch) ||
    BigInt(watermark.epoch) > 9_223_372_036_854_775_807n ||
    !isoUtc(watermark.envelopesThrough) ||
    !isoUtc(watermark.occurrencesThrough) ||
    !isoUtc(watermark.capturedAt) ||
    !isoUtc(from) ||
    Date.parse(from) > Date.parse(watermark.envelopesThrough) ||
    Date.parse(from) > Date.parse(watermark.occurrencesThrough) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000
  ) {
    throw new ParityError('OPS_PARITY_INVALID_INPUT');
  }
  return { from, timeoutMs };
}

// Key of one logical row on the target side, given aliases s (source) and t (target).
function matchPredicate(stream: StreamName, direction: BackfillDirection): string {
  if (stream === 'envelopes') {
    const { source, target } = sides(stream, direction);
    return `t.id = s.id AND t.${target.ts} = s.${source.ts}`;
  }
  return direction === 'legacy-to-daily'
    ? 't.id = s.id AND t.first_indexed_at = s.received_at'
    : 't.id = s.id AND t.occurred_at = s.occurred_at';
}

// Timestamp on the source row that decides which target partition the row lands in.
function targetPartitionTs(stream: StreamName, direction: BackfillDirection): string {
  if (stream === 'envelopes') return `s.${sides(stream, direction).source.ts}`;
  return direction === 'legacy-to-daily' ? 's.received_at' : 's.occurred_at';
}

const count = async (tx: OpsTransaction, sql: string, parameters: unknown[]): Promise<number> =>
  Number((await tx.query<{ n: string }>(sql, parameters)).rows[0]?.n ?? '0');

function parityTimeoutError(): Error & { code: string } {
  const error = new Error('OPS_PARITY_TIMEOUT') as Error & { code: string };
  error.code = '57014';
  return error;
}

function remainingTimeoutMs(deadlineAt: number): number {
  return Math.ceil(deadlineAt - performance.now());
}

function withDeadline(tx: OpsTransaction, deadlineAt: number): OpsTransaction {
  return {
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
      const remainingMs = remainingTimeoutMs(deadlineAt);
      if (remainingMs <= 0) throw parityTimeoutError();
      await tx.query(`SET LOCAL statement_timeout = '${remainingMs}ms'`);
      if (remainingTimeoutMs(deadlineAt) <= 0) throw parityTimeoutError();
      return tx.query<T>(sql, parameters);
    }
  };
}

async function compareStream(
  tx: OpsTransaction,
  input: {
    stream: StreamName;
    direction: BackfillDirection;
    from: string;
    through: string;
  }
): Promise<{
  missing: number;
  unexpected: number;
  hashMismatch: number;
  partitionsMissing: number;
}> {
  const { stream, direction } = input;
  const { source, target } = sides(stream, direction);
  const cols = stream === 'envelopes' ? envelopeColumns : eventColumns;
  const match = matchPredicate(stream, direction);
  const params = [input.from, input.through];
  // V2 also accepts sources the legacy CHECK forbids; the backfill skips those, so parity ignores them.
  const sourceFilter = direction === 'daily-to-legacy' ? `AND s.source IN ${legacySources}` : '';
  const sourceWindowTs = stream === 'events' ? 's.occurred_at' : `s.${source.ts}`;
  const targetWindowTs = stream === 'events' ? 't.occurred_at' : `t.${target.ts}`;
  const sourceWindow = `${sourceWindowTs} >= $1::timestamptz AND ${sourceWindowTs} <= $2::timestamptz ${sourceFilter}`;
  const targetWindow = `${targetWindowTs} >= $1::timestamptz AND ${targetWindowTs} <= $2::timestamptz`;

  const partitionsMissing = await count(
    tx,
    String.raw`SELECT count(*)::text AS n
       FROM (SELECT DISTINCT (${targetPartitionTs(stream, direction)} AT TIME ZONE 'UTC')::date AS d
               FROM ${source.table} s WHERE ${sourceWindow}) days
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = '${target.table}'::regclass
           AND (days.d::timestamp AT TIME ZONE 'UTC')
                 >= (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \(''([^'']+)''\)'))[1]::timestamptz
           AND (days.d::timestamp AT TIME ZONE 'UTC')
                 < (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \(''([^'']+)''\)'))[1]::timestamptz)`,
    params
  );
  const missing = await count(
    tx,
    `SELECT count(*)::text AS n FROM ${source.table} s
      WHERE ${sourceWindow}
        AND NOT EXISTS (SELECT 1 FROM ${target.table} t WHERE ${match})`,
    params
  );
  const unexpected = await count(
    tx,
    `SELECT count(*)::text AS n FROM ${target.table} t
      WHERE ${targetWindow}
        AND NOT EXISTS (SELECT 1 FROM ${source.table} s WHERE ${match})`,
    params
  );
  const hashMismatch = await count(
    tx,
    `SELECT count(*)::text AS n
       FROM ${source.table} s JOIN ${target.table} t ON ${match}
      WHERE ${sourceWindow}
        AND md5(row(${cols.map((c) => `s.${c}`).join(', ')})::text)
         <> md5(row(${cols.map((c) => `t.${c}`).join(', ')})::text)`,
    params
  );
  return { missing, unexpected, hashMismatch, partitionsMissing };
}

export async function compareErrorParity(input: ParityInput): Promise<ParityResult> {
  const { from, timeoutMs } = validate(input);
  const { watermark, direction } = input;
  const legacyEnvelopes = 'ingest_envelopes';
  const deadlineAt = performance.now() + timeoutMs;

  try {
    return await input.database.transaction(async (tx: OpsTransaction) => {
      // One snapshot for every query, and no way to write.
      if (remainingTimeoutMs(deadlineAt) <= 0) throw parityTimeoutError();
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const statementTimeoutMs = remainingTimeoutMs(deadlineAt);
      if (statementTimeoutMs <= 0) throw parityTimeoutError();
      await tx.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
      const lockTimeoutMs = remainingTimeoutMs(deadlineAt);
      if (lockTimeoutMs <= 0) throw parityTimeoutError();
      await tx.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
      const boundedTx = withDeadline(tx, deadlineAt);

      const envelopes = await compareStream(boundedTx, {
        stream: 'envelopes',
        direction,
        from,
        through: watermark.envelopesThrough
      });
      const events = await compareStream(boundedTx, {
        stream: 'events',
        direction,
        from,
        through: watermark.occurrencesThrough
      });

      const envSides = sides('envelopes', direction);
      const evtSides = sides('events', direction);
      const envMatch = matchPredicate('envelopes', direction);
      const envParams = [from, watermark.envelopesThrough];
      const processing = (side: 'source' | 'target') => {
        const dailySide = (side === 'source') === (direction === 'daily-to-legacy');
        return dailySide
          ? { table: 'ingest_processing_v2', fk: 'envelope_first_indexed_at' }
          : { table: 'ingest_processing', fk: 'envelope_received_at' };
      };
      const sp = processing('source');
      const tp = processing('target');
      const processingRow = (alias: string) =>
        `row(${processingColumns.map((c) => `${alias}.${c}`).join(', ')})::text`;

      // Claim/processing state of every matched envelope; a processing row on one side only counts.
      let stateMismatch = await count(
        boundedTx,
        `SELECT count(*)::text AS n
           FROM ${envSides.source.table} s
           JOIN ${envSides.target.table} t ON ${envMatch}
           LEFT JOIN ${sp.table} sp ON sp.envelope_id = s.id AND sp.${sp.fk} = s.${envSides.source.ts}
           LEFT JOIN ${tp.table} tp ON tp.envelope_id = t.id AND tp.${tp.fk} = t.${envSides.target.ts}
          WHERE s.${envSides.source.ts} >= $1::timestamptz AND s.${envSides.source.ts} <= $2::timestamptz
            AND ((sp.envelope_id IS NULL) <> (tp.envelope_id IS NULL)
              OR md5(${processingRow('sp')}) <> md5(${processingRow('tp')}))`,
        envParams
      );
      const generation = await boundedTx.query<{ epoch: string }>(
        'SELECT epoch::text AS epoch FROM ops_schema_generation WHERE singleton = true'
      );
      if (generation.rows.length !== 1 || generation.rows[0]?.epoch !== watermark.epoch) {
        stateMismatch += 1;
      }
      // Dead letters pointing at an envelope that exists in neither store.
      stateMismatch += await count(
        boundedTx,
        `SELECT count(*)::text AS n FROM ingest_dead_letters dl
          WHERE dl.envelope_id IS NOT NULL
            AND dl.received_at >= $1::timestamptz AND dl.received_at <= $2::timestamptz
            AND NOT EXISTS (SELECT 1 FROM ${legacyEnvelopes} e WHERE e.id = dl.envelope_id)
            AND NOT EXISTS (SELECT 1 FROM ingest_envelopes_v2 e WHERE e.id = dl.envelope_id)`,
        envParams
      );
      // Shared issue state must cover the occurrence count and latest timestamp on either side.
      // Use the greater per-issue count: during overlap both stores contain the same logical rows.
      const eventSourceFilter =
        direction === 'daily-to-legacy' ? `AND s.source IN ${legacySources}` : '';
      stateMismatch += await count(
        boundedTx,
        `WITH side_counts AS (
           SELECT s.issue_id, count(*) AS n, max(s.occurred_at) AS latest
             FROM ${evtSides.source.table} s
            WHERE s.occurred_at >= $1::timestamptz AND s.occurred_at <= $2::timestamptz
              ${eventSourceFilter}
            GROUP BY s.issue_id
           UNION ALL
           SELECT t.issue_id, count(*) AS n, max(t.occurred_at) AS latest
             FROM ${evtSides.target.table} t
            WHERE t.occurred_at >= $1::timestamptz AND t.occurred_at <= $2::timestamptz
            GROUP BY t.issue_id
         ), grouped AS (
           SELECT issue_id, max(n) AS n, max(latest) AS latest FROM side_counts GROUP BY issue_id
         )
         SELECT count(*)::text AS n FROM grouped g
           JOIN error_issues i ON i.id = g.issue_id
          WHERE i.occurrence_count < g.n OR i.last_seen_at < g.latest`,
        [from, watermark.occurrencesThrough]
      );
      // alert_deliveries is shared by both schema generations; reject contradictory terminal state
      // for issues in this checked window rather than pretending it has a second copy to compare.
      stateMismatch += await count(
        boundedTx,
        `WITH checked_issues AS (
           SELECT DISTINCT s.issue_id FROM ${evtSides.source.table} s
            WHERE s.occurred_at >= $1::timestamptz AND s.occurred_at <= $2::timestamptz
              ${eventSourceFilter}
           UNION
           SELECT DISTINCT t.issue_id FROM ${evtSides.target.table} t
            WHERE t.occurred_at >= $1::timestamptz AND t.occurred_at <= $2::timestamptz
         )
         SELECT count(*)::text AS n FROM alert_deliveries d
          JOIN checked_issues i ON i.issue_id = d.issue_id
         WHERE d.delivered_at IS NOT NULL AND d.failed_at IS NOT NULL`,
        [from, watermark.occurrencesThrough]
      );
      // A dedup key that was ACKed must have its payload somewhere; with none the ACK is a lie.
      const orphanAcks = await count(
        boundedTx,
        `SELECT count(*)::text AS n FROM ingest_idempotency a
          WHERE a.accepted_at >= $1::timestamptz AND a.accepted_at <= $2::timestamptz
            AND NOT EXISTS (SELECT 1 FROM ${legacyEnvelopes} e
                             WHERE e.ingest_client_id = a.ingest_client_id AND e.idempotency_key = a.idempotency_key)
            AND NOT EXISTS (SELECT 1 FROM ingest_envelopes_v2 e
                             WHERE e.ingest_client_id = a.ingest_client_id AND e.idempotency_key = a.idempotency_key)`,
        envParams
      );

      const missing = envelopes.missing + events.missing + orphanAcks;
      const unexpected = envelopes.unexpected + events.unexpected;
      const hashMismatch = envelopes.hashMismatch + events.hashMismatch;
      return {
        ok:
          envelopes.partitionsMissing + events.partitionsMissing === 0 &&
          missing + unexpected + stateMismatch + hashMismatch === 0,
        missing,
        unexpected,
        stateMismatch,
        hashMismatch
      };
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === '57014' || code === '55P03') {
      return {
        ok: false,
        missing: 0,
        unexpected: 0,
        stateMismatch: 0,
        hashMismatch: 0
      };
    }
    throw error;
  }
}
