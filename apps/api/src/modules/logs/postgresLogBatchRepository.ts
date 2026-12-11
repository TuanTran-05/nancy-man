import type {
  LogBatchAck,
  LogCursor,
  LogRecord,
  LogSegment
} from '../../../../../packages/contracts/src/opsLogs.js';
import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';
import type { LogQuota } from './logQuota.js';

/** A request-level rejection with a stable code. 4xx = fix the request, 503 = retry later. */
export class LogBatchRejection extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 409 | 413 | 415 | 503,
    readonly code: string,
    readonly retryAfterSeconds?: number
  ) {
    super(code);
    this.name = 'LogBatchRejection';
  }
}

/** Conservative per-row budget: heap row + btree indexes + trigram GIN + TOAST headroom. */
const ROW_OVERHEAD_BYTES = 512;
const MESSAGE_FACTOR = 3;
const TEXT_FACTOR = 2;
/** Default hard ceiling for rows in log_gaps (the "own cap" of the gap metadata). */
export const DEFAULT_LOG_GAP_ROW_CAP = 10_000;

const QUOTA_LOCK = "hashtextextended('ops:log_ingest:quota', 0)";

const byteLength = (value: string | undefined): number =>
  value ? Buffer.byteLength(value, 'utf8') : 0;

export function estimateRecordBytes(record: LogRecord): number {
  return (
    ROW_OVERHEAD_BYTES +
    MESSAGE_FACTOR * byteLength(record.message) +
    TEXT_FACTOR *
      (byteLength(record.unit) +
        byteLength(record.sourceId) +
        byteLength(record.requestId) +
        byteLength(record.release))
  );
}

export type SegmentAdmissionPlan = {
  admitted: LogRecord[];
  dropped: LogRecord[];
  estimateBytes: number;
};

/**
 * Decides, record by record and in order, what the store may keep.
 * - free >= lowWarningMinFreeBytes: every severity; below it debug/info/notice are shed;
 *   below errorOnlyBelowFreeBytes only error/critical remain.
 * - Content stops before free space would fall under reserveBytes (even for critical).
 * - Ceilings on used + open reservations + admitted: warning-and-lower <= soft, error <= hard,
 *   critical <= hard + spill.
 */
export function planSegmentAdmission(input: {
  records: readonly LogRecord[];
  quota: LogQuota;
  freeBytes: number;
  usedBytes: number;
  reservedBytes: number;
}): SegmentAdmissionPlan {
  const { quota } = input;
  const admitted: LogRecord[] = [];
  const dropped: LogRecord[] = [];
  let admittedBytes = 0;
  for (const record of input.records) {
    const estimate = estimateRecordBytes(record);
    const projected = input.usedBytes + input.reservedBytes + admittedBytes + estimate;
    const severity = record.severity;
    let allowed: boolean;
    if (input.freeBytes - admittedBytes - estimate < quota.reserveBytes) {
      allowed = false;
    } else if (severity === 'critical') {
      allowed = projected <= quota.hardBytes + quota.spillBytes;
    } else if (severity === 'error') {
      allowed = projected <= quota.hardBytes;
    } else if (severity === 'warning') {
      allowed = input.freeBytes >= quota.errorOnlyBelowFreeBytes && projected <= quota.softBytes;
    } else {
      allowed = input.freeBytes >= quota.lowWarningMinFreeBytes && projected <= quota.softBytes;
    }
    if (allowed) {
      admitted.push(record);
      admittedBytes += estimate;
    } else {
      dropped.push(record);
    }
  }
  return { admitted, dropped, estimateBytes: admittedBytes };
}

type CursorRow = {
  committed_through: LogCursor;
  last_segment_id: string;
  last_disposition: 'stored' | 'dropped-recorded';
  last_stored_count: number;
  last_gap_count: string | null;
};

function cursorGeneration(cursor: LogCursor): number {
  return cursor.kind === 'file' ? cursor.generation : 0;
}

export class PostgresLogBatchRepository {
  constructor(
    private readonly database: Pick<TransactionalQueryDatabase, 'query' | 'transaction'>,
    private readonly options: { gapRowCap?: number } = {}
  ) {}

  async isLogIngestEnabled(): Promise<boolean> {
    const { rows } = await this.database.query<{ enabled: boolean }>(
      `SELECT enabled FROM ops_feature_flags WHERE key = 'log_ingest'`
    );
    return rows[0]?.enabled === true;
  }

  /**
   * One transaction under a store-wide advisory lock: replay check, quota arithmetic, records, gaps,
   * reservation and cursor commit together. A failure rolls everything back, so the cursor only
   * advances together with a durable ACK.
   */
  async acceptLogSegment(input: {
    segment: LogSegment;
    quota: LogQuota;
    freeBytes: number;
    receivedAt: Date;
  }): Promise<LogBatchAck> {
    const { segment, quota, receivedAt } = input;
    const gapRowCap = this.options.gapRowCap ?? DEFAULT_LOG_GAP_ROW_CAP;
    try {
      return await this.database.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${QUOTA_LOCK})`);

        const { rows: cursorRows } = await tx.query<CursorRow>(
          `SELECT committed_through, last_segment_id, last_disposition, last_stored_count,
                  last_gap_count::text AS last_gap_count
             FROM logagent_cursors WHERE source_id = $1`,
          [segment.sourceId]
        );
        const known = cursorRows[0];
        if (known && known.last_segment_id === segment.segmentId) {
          return {
            segmentId: segment.segmentId,
            disposition: known.last_disposition,
            committedThrough: known.committed_through,
            storedCount: known.last_stored_count,
            gapCount: known.last_gap_count === null ? null : Number(known.last_gap_count)
          };
        }

        await tx.query(
          `UPDATE log_quota_reservations
              SET released_at = $1, release_reason = 'expired'
            WHERE released_at IS NULL AND expires_at <= $1`,
          [receivedAt]
        );
        const { rows: usage } = await tx.query<{ used: string; reserved: string }>(
          `SELECT
             (SELECT coalesce(sum(pg_total_relation_size(inhrelid)), 0)::text
                FROM pg_inherits WHERE inhparent = 'log_events'::regclass) AS used,
             (SELECT coalesce(sum(estimate_bytes), 0)::text
                FROM log_quota_reservations WHERE released_at IS NULL) AS reserved`
        );
        const plan = planSegmentAdmission({
          records: segment.records,
          quota,
          freeBytes: input.freeBytes,
          usedBytes: Number(usage[0]!.used),
          reservedBytes: Number(usage[0]!.reserved)
        });

        let reservationId: string | null = null;
        if (plan.admitted.length > 0) {
          const { rows } = await tx.query<{ id: string }>(
            `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner)
             VALUES ($1, $2, $3, 'log-receiver') RETURNING id`,
            [segment.sourceId, cursorGeneration(segment.to), plan.estimateBytes]
          );
          reservationId = rows[0]!.id;
          await tx.query(
            `INSERT INTO log_events (id, first_indexed_at, occurred_at, source_id, unit, severity, message,
                                     request_id, release, self)
             SELECT r.id, $1::timestamptz, r.occurred_at, r.source_id, r.unit, r.severity, r.message,
                    r.request_id, r.release, r.self
               FROM unnest($2::text[], $3::timestamptz[], $4::text[], $5::text[], $6::text[], $7::text[],
                           $8::text[], $9::text[], $10::boolean[])
                    AS r(id, occurred_at, source_id, unit, severity, message, request_id, release, self)
              WHERE NOT EXISTS (
                SELECT 1 FROM log_events e
                 WHERE e.id = r.id AND e.first_indexed_at >= $1::timestamptz - interval '3 days'
              )`,
            [
              receivedAt,
              plan.admitted.map((r) => r.id),
              plan.admitted.map((r) => r.occurredAt),
              plan.admitted.map((r) => r.sourceId),
              plan.admitted.map((r) => r.unit),
              plan.admitted.map((r) => r.severity),
              plan.admitted.map((r) => r.message),
              plan.admitted.map((r) => r.requestId ?? null),
              plan.admitted.map((r) => r.release ?? null),
              plan.admitted.map((r) => r.self)
            ]
          );
        }

        const gaps: Array<{
          from: LogCursor;
          to: LogCursor | null;
          observedAt: string;
          count: number | null;
          reason: string;
        }> = [];
        if (segment.gap) {
          gaps.push({
            from: segment.gap.from,
            to: segment.gap.to,
            observedAt: segment.gap.observedAt,
            count: segment.gap.count,
            reason: segment.gap.reason
          });
        }
        if (plan.dropped.length > 0) {
          gaps.push({
            from: segment.from,
            to: segment.to,
            observedAt: receivedAt.toISOString(),
            count: plan.dropped.length,
            reason: 'quota'
          });
        }
        for (const gap of gaps) {
          const { rows: existing } = await tx.query<{ n: string; present: boolean }>(
            `SELECT (SELECT count(*) FROM log_gaps)::text AS n,
                    EXISTS (SELECT 1 FROM log_gaps WHERE source_id = $1 AND from_cursor = $2::jsonb) AS present`,
            [segment.sourceId, JSON.stringify(gap.from)]
          );
          if (!existing[0]!.present && Number(existing[0]!.n) >= gapRowCap) {
            throw new LogBatchRejection(503, 'LOG_GAP_CAP_REACHED', 30);
          }
          await tx.query(
            `INSERT INTO log_gaps (source_id, from_cursor, to_cursor, observed_at, count, reason)
             VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6)
             ON CONFLICT (source_id, from_cursor) DO UPDATE
               SET to_cursor = EXCLUDED.to_cursor,
                   count = CASE WHEN log_gaps.count IS NULL OR EXCLUDED.count IS NULL
                                THEN NULL ELSE greatest(log_gaps.count, EXCLUDED.count) END`,
            [
              segment.sourceId,
              JSON.stringify(gap.from),
              gap.to ? JSON.stringify(gap.to) : null,
              gap.observedAt,
              gap.count,
              gap.reason
            ]
          );
        }

        if (reservationId) {
          await tx.query(
            `UPDATE log_quota_reservations SET released_at = $2, release_reason = 'committed' WHERE id = $1`,
            [reservationId, receivedAt]
          );
        }

        const writerGapCount = segment.gap ? segment.gap.count : 0;
        const gapCount = writerGapCount === null ? null : writerGapCount + plan.dropped.length;
        const disposition =
          segment.records.length > 0 && plan.admitted.length === 0 && plan.dropped.length > 0
            ? ('dropped-recorded' as const)
            : ('stored' as const);
        await tx.query(
          `INSERT INTO logagent_cursors (source_id, committed_through, last_segment_id, last_disposition,
                                         last_stored_count, last_gap_count, acked_at)
           VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7)
           ON CONFLICT (source_id) DO UPDATE
             SET committed_through = EXCLUDED.committed_through,
                 last_segment_id = EXCLUDED.last_segment_id,
                 last_disposition = EXCLUDED.last_disposition,
                 last_stored_count = EXCLUDED.last_stored_count,
                 last_gap_count = EXCLUDED.last_gap_count,
                 acked_at = EXCLUDED.acked_at`,
          [
            segment.sourceId,
            JSON.stringify(segment.to),
            segment.segmentId,
            disposition,
            plan.admitted.length,
            gapCount,
            receivedAt
          ]
        );
        return {
          segmentId: segment.segmentId,
          disposition,
          committedThrough: segment.to,
          storedCount: plan.admitted.length,
          gapCount
        };
      });
    } catch (error) {
      if (error instanceof LogBatchRejection) throw error;
      // 23514: no partition covers first_indexed_at (the daily partition job has not run yet).
      if ((error as { code?: string }).code === '23514') {
        throw new LogBatchRejection(503, 'LOG_PARTITION_MISSING', 30);
      }
      throw error;
    }
  }
}
