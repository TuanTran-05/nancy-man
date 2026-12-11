import type {
  OpsRuntimeDatabase,
  OpsTransaction
} from '../../../../packages/db/src/opsSchemaAdmission.js';

// OM-27b: resumable, WAL-bounded copy between the legacy monthly tables and the V2 daily tables.
// Copies immutable columns verbatim (first_indexed_at = received_at for legacy rows), never deletes
// the source, never touches the shared ingest_idempotency ledger (no new ACKs), and does not switch
// schema or purge: the final watermark belongs to OM-27d, retention to OM-27e.
//
// maxRows bounds the primary rows (envelopes + events) copied per call; processing rows ride with
// their envelope. The WAL budget is checked after each committed chunk, so a call can overshoot by at
// most one chunk. A filesystem budget is not an input here (OM-02 gates the job window).

export type BackfillDirection = 'legacy-to-daily' | 'daily-to-legacy';
export type BackfillInput = {
  database: OpsRuntimeDatabase;
  from: string;
  to: string;
  maxRows: number;
  maxWalBytes: number;
  direction: BackfillDirection;
  signal: AbortSignal;
};
export type BackfillResult = {
  cursor: string | null;
  copied: number;
  skipped: number;
  lagBytes: number;
  done: boolean;
};

const maxChunk = 500;
const minChunk = 25;
const slowChunkMs = 2_000;
const fastChunkMs = 500;
const lockTimeoutMs = 2_000;
const utcFormat = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
export const legacySources = `('browser','api','database','job','provider','process','synthetic')`;

export type StreamName = 'envelopes' | 'events';
const streams: readonly StreamName[] = ['envelopes', 'events'];

export type Side = { table: string; ts: string };
export function sides(
  stream: StreamName,
  direction: BackfillDirection
): { source: Side; target: Side } {
  const legacy: Side =
    stream === 'envelopes'
      ? { table: 'ingest_envelopes', ts: 'received_at' }
      : { table: 'error_events', ts: 'occurred_at' };
  const daily: Side =
    stream === 'envelopes'
      ? { table: 'ingest_envelopes_v2', ts: 'first_indexed_at' }
      : { table: 'error_events_v2', ts: 'first_indexed_at' };
  return direction === 'legacy-to-daily'
    ? { source: legacy, target: daily }
    : { source: daily, target: legacy };
}

export const envelopeColumns = [
  'id',
  'received_at',
  'ingest_client_id',
  'idempotency_key',
  'event_id',
  'source',
  'request_id',
  'trace_id',
  'release_id',
  'payload',
  'payload_hash',
  'redacted'
];
export const eventColumns = [
  'id',
  'occurred_at',
  'received_at',
  'event_id',
  'issue_id',
  'ingest_client_id',
  'source',
  'severity',
  'request_id',
  'trace_id',
  'release_id',
  'user_reference',
  'session_hash',
  'route',
  'method',
  'http_status',
  'error_code',
  'exception_type',
  'safe_message',
  'stack_trace',
  'component_stack',
  'context',
  'breadcrumbs'
];
export const processingColumns = [
  'received_at',
  'state',
  'attempt_count',
  'next_attempt_at',
  'claimed_at',
  'claimed_by',
  'processed_at',
  'last_error_code',
  'last_error_detail'
];

class BackfillError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'BackfillError';
  }
}

function validate(input: BackfillInput): { from: number; to: number } {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const isoUtc = (value: string) => /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(value);
  if (
    !isoUtc(input.from) ||
    !isoUtc(input.to) ||
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from >= to ||
    !Number.isSafeInteger(input.maxRows) ||
    input.maxRows < 1 ||
    !Number.isFinite(input.maxWalBytes) ||
    input.maxWalBytes < 0 ||
    (input.direction !== 'legacy-to-daily' && input.direction !== 'daily-to-legacy')
  ) {
    throw new BackfillError('OPS_BACKFILL_INVALID_INPUT');
  }
  return { from, to };
}

type Key = { ts: string; id: string };
type ChunkOutcome = {
  busy: boolean;
  completed: boolean;
  selected: number;
  copied: number;
  skipped: number;
  last: Key | null;
};

async function copyChunk(input: {
  database: OpsRuntimeDatabase;
  direction: BackfillDirection;
  stream: StreamName;
  from: string;
  to: string;
  limit: number;
}): Promise<ChunkOutcome> {
  const { direction, stream } = input;
  const { source, target } = sides(stream, direction);
  return input.database.transaction(async (tx: OpsTransaction) => {
    await tx.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
    // One worker per direction; a second worker backs off instead of waiting (no double copy).
    const lock = await tx.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked',
      [`edutrack-ops-error-backfill:${direction}`]
    );
    if (!lock.rows[0]?.locked) {
      return { busy: true, completed: false, selected: 0, copied: 0, skipped: 0, last: null };
    }
    await tx.query(
      `INSERT INTO ops_error_backfill_checkpoint (direction, stream, window_from, window_to)
       VALUES ($1, $2, $3::timestamptz, $4::timestamptz) ON CONFLICT DO NOTHING`,
      [direction, stream, input.from, input.to]
    );
    const checkpoint = (
      await tx.query<{ completed: boolean; ts: string | null; id: string | null }>(
        `SELECT completed, to_char(cursor_ts AT TIME ZONE 'UTC', ${utcFormat}) AS ts, cursor_id::text AS id
           FROM ops_error_backfill_checkpoint
          WHERE direction = $1 AND stream = $2 AND window_from = $3::timestamptz AND window_to = $4::timestamptz
          FOR UPDATE`,
        [direction, stream, input.from, input.to]
      )
    ).rows[0];
    if (!checkpoint) throw new BackfillError('OPS_BACKFILL_CHECKPOINT_MISSING');
    if (checkpoint.completed) {
      return { busy: false, completed: true, selected: 0, copied: 0, skipped: 0, last: null };
    }

    const batch = (
      await tx.query<{ id: string; ts: string; day: string }>(
        `SELECT id::text AS id, to_char(${source.ts} AT TIME ZONE 'UTC', ${utcFormat}) AS ts,
                to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
           FROM ${source.table}
          WHERE ${source.ts} >= $1::timestamptz AND ${source.ts} < $2::timestamptz
            AND ($3::timestamptz IS NULL OR (${source.ts}, id) > ($3::timestamptz, $4::uuid))
          ORDER BY ${source.ts}, id
          LIMIT $5`,
        [input.from, input.to, checkpoint.ts, checkpoint.id, input.limit]
      )
    ).rows;
    if (batch.length === 0) {
      await tx.query(
        `UPDATE ops_error_backfill_checkpoint SET completed = true, updated_at = now()
          WHERE direction = $1 AND stream = $2 AND window_from = $3::timestamptz AND window_to = $4::timestamptz`,
        [direction, stream, input.from, input.to]
      );
      return { busy: false, completed: true, selected: 0, copied: 0, skipped: 0, last: null };
    }
    const ids = batch.map((row) => row.id);
    const stamps = batch.map((row) => row.ts);

    if (direction === 'legacy-to-daily') {
      const days = batch.map((row) => row.day).sort();
      await tx.query('SELECT ensure_ops_daily_partitions($1::date, $2::date)', [
        days[0],
        days[days.length - 1]
      ]);
    }

    const cols = stream === 'envelopes' ? envelopeColumns : eventColumns;
    const select = cols.map((c) => `s.${c}`).join(', ');
    const insertCols = [...cols, ...(direction === 'legacy-to-daily' ? ['first_indexed_at'] : [])];
    const insertSelect = [
      select,
      ...(direction === 'legacy-to-daily' ? ['s.received_at'] : [])
    ].join(', ');
    // daily -> legacy: V2 allows sources the legacy CHECK does not; those rows are skipped, not failed.
    const sourceFilter = direction === 'daily-to-legacy' ? `AND s.source IN ${legacySources}` : '';
    const daily = direction === 'legacy-to-daily';
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO ${target.table} (${insertCols.join(', ')})
       SELECT ${insertSelect}
         FROM ${source.table} s
         JOIN unnest($1::uuid[], $2::timestamptz[]) AS k(id, ts) ON s.id = k.id AND s.${source.ts} = k.ts
        WHERE true ${sourceFilter}
       ORDER BY s.${source.ts}, s.id
       ON CONFLICT DO NOTHING
       RETURNING id::text AS id`,
      [ids, stamps]
    );

    if (stream === 'envelopes') {
      const pSource = daily
        ? { table: 'ingest_processing', fk: 'envelope_received_at' }
        : { table: 'ingest_processing_v2', fk: 'envelope_first_indexed_at' };
      const pTarget = daily
        ? { table: 'ingest_processing_v2', fk: 'envelope_first_indexed_at' }
        : { table: 'ingest_processing', fk: 'envelope_received_at' };
      await tx.query(
        `INSERT INTO ${pTarget.table} (envelope_id, ${pTarget.fk}, ${processingColumns.join(', ')})
         SELECT p.envelope_id, p.${pSource.fk}, ${processingColumns.map((c) => `p.${c}`).join(', ')}
           FROM ${pSource.table} p
           JOIN unnest($1::uuid[], $2::timestamptz[]) AS k(id, ts)
             ON p.envelope_id = k.id AND p.${pSource.fk} = k.ts
           JOIN ${pTarget.table === 'ingest_processing_v2' ? 'ingest_envelopes_v2' : 'ingest_envelopes'} e
             ON e.id = p.envelope_id
            AND e.${pTarget.table === 'ingest_processing_v2' ? 'first_indexed_at' : 'received_at'} = p.${pSource.fk}
         ON CONFLICT DO NOTHING`,
        [ids, stamps]
      );
    }

    // Row checksum: every key that exists on both sides must carry identical shared columns. The
    // target row is found by its own primary key, which for events is not the window timestamp:
    // V2 is keyed (id, first_indexed_at = source received_at), legacy (id, occurred_at).
    const targetKey =
      stream === 'envelopes'
        ? `t.${target.ts} = s.${source.ts}`
        : direction === 'legacy-to-daily'
          ? 't.first_indexed_at = s.received_at'
          : 't.occurred_at = s.occurred_at';
    const mismatch = await tx.query(
      `SELECT 1
         FROM ${source.table} s
         JOIN unnest($1::uuid[], $2::timestamptz[]) AS k(id, ts) ON s.id = k.id AND s.${source.ts} = k.ts
         JOIN ${target.table} t ON t.id = s.id AND ${targetKey}
        WHERE md5(row(${cols.map((c) => `s.${c}`).join(', ')})::text)
           <> md5(row(${cols.map((c) => `t.${c}`).join(', ')})::text)
        LIMIT 1`,
      [ids, stamps]
    );
    if (mismatch.rows.length > 0) throw new BackfillError('OPS_BACKFILL_CHECKSUM_MISMATCH');

    const last = batch[batch.length - 1]!;
    const copied = inserted.rows.length;
    const skipped = batch.length - copied;
    await tx.query(
      `UPDATE ops_error_backfill_checkpoint
          SET cursor_ts = $5::timestamptz, cursor_id = $6::uuid, copied = copied + $7, skipped = skipped + $8,
              completed = $9, updated_at = now()
        WHERE direction = $1 AND stream = $2 AND window_from = $3::timestamptz AND window_to = $4::timestamptz`,
      [
        direction,
        stream,
        input.from,
        input.to,
        last.ts,
        last.id,
        copied,
        skipped,
        batch.length < input.limit
      ]
    );
    return {
      busy: false,
      completed: batch.length < input.limit,
      selected: batch.length,
      copied,
      skipped,
      last: { ts: last.ts, id: last.id }
    };
  });
}

async function walPosition(database: OpsRuntimeDatabase): Promise<bigint> {
  const { rows } = await database.query<{ lsn: string }>(
    `SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::bigint::text AS lsn`
  );
  return BigInt(rows[0]?.lsn ?? '0');
}

async function replicationLagBytes(database: OpsRuntimeDatabase): Promise<number> {
  const { rows } = await database.query<{ lag: string }>(
    `SELECT coalesce(max(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)), 0)::bigint::text AS lag
       FROM pg_stat_replication`
  );
  return Number(rows[0]?.lag ?? '0');
}

export async function backfillErrorWindow(input: BackfillInput): Promise<BackfillResult> {
  validate(input);
  const { database, direction } = input;
  let copied = 0;
  let skipped = 0;
  let chunk = maxChunk;
  let cursor: string | null = null;
  let paused = false;
  const walStart = await walPosition(database);
  let lagBytes = await replicationLagBytes(database);

  outer: for (const stream of streams) {
    for (;;) {
      if (input.signal.aborted) {
        paused = true;
        break outer;
      }
      const remaining = input.maxRows - copied;
      if (remaining <= 0) {
        paused = true;
        break outer;
      }
      const started = Date.now();
      let outcome: ChunkOutcome;
      try {
        outcome = await copyChunk({
          database,
          direction,
          stream,
          from: input.from,
          to: input.to,
          limit: Math.min(chunk, remaining)
        });
      } catch (error) {
        if ((error as { code?: string }).code === '55P03') {
          // lock budget exceeded: narrow the chunk; at the floor, pause instead of hammering.
          if (chunk <= minChunk) {
            paused = true;
            break outer;
          }
          chunk = Math.max(minChunk, Math.floor(chunk / 2));
          continue;
        }
        throw error;
      }
      if (outcome.busy) {
        paused = true;
        break outer;
      }
      copied += outcome.copied;
      skipped += outcome.skipped;
      if (outcome.last) cursor = `${stream}:${outcome.last.ts}|${outcome.last.id}`;
      const elapsed = Date.now() - started;
      if (elapsed > slowChunkMs) chunk = Math.max(minChunk, Math.floor(chunk / 2));
      else if (elapsed < fastChunkMs) chunk = Math.min(maxChunk, chunk * 2);

      lagBytes = await replicationLagBytes(database);
      const walBytes = (await walPosition(database)) - walStart;
      if (walBytes >= BigInt(Math.floor(input.maxWalBytes)) || lagBytes >= input.maxWalBytes) {
        paused = true;
        break outer;
      }
      if (outcome.completed) break;
    }
  }

  let done = false;
  if (!paused) {
    const { rows } = await database.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ops_error_backfill_checkpoint
        WHERE direction = $1 AND window_from = $2::timestamptz AND window_to = $3::timestamptz AND completed`,
      [direction, input.from, input.to]
    );
    done = Number(rows[0]?.n ?? '0') === streams.length;
  }
  return { cursor, copied, skipped, lagBytes, done };
}
