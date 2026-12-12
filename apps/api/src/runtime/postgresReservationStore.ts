import {
  newReservationId,
  type FinishReason,
  type ReservationKind,
  type ReservationRow,
  type ReservationStore
} from './freezeGate.js';

type QueryExecutor = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};
type QueryDatabase = QueryExecutor & {
  transaction?: <T>(operation: (database: QueryExecutor) => Promise<T>) => Promise<T>;
};

type Row = {
  id: string;
  kind: ReservationKind;
  owner: string;
  subjectRef: string | null;
  startedAt: Date;
  heartbeatAt: Date;
  finishedAt: Date | null;
  finishedReason: FinishReason | null;
  ambiguousAt: Date | null;
  stale: boolean;
};

const COLUMNS = `id, kind, owner, subject_ref AS "subjectRef", started_at AS "startedAt",
  heartbeat_at AS "heartbeatAt", finished_at AS "finishedAt", finished_reason AS "finishedReason",
  ambiguous_at AS "ambiguousAt"`;

/** ReservationStore over `ops_privileged_reservations` (migration 0029). */
export function createPostgresReservationStore(database: QueryDatabase): ReservationStore {
  const finish = async (id: string, reason: FinishReason): Promise<boolean> => {
    const { rows } = await database.query<{ id: string }>(
      `UPDATE ops_privileged_reservations
          SET finished_at = now(), finished_reason = $2
        WHERE id = $1 AND finished_at IS NULL
        RETURNING id`,
      [id, reason]
    );
    return rows.length === 1;
  };
  return {
    async insert(kind, owner) {
      const id = newReservationId();
      if (kind !== 'config_apply') {
        await database.query(
          `INSERT INTO ops_privileged_reservations (id, kind, owner) VALUES ($1, $2, $3)`,
          [id, kind, owner]
        );
        return { id, created: true };
      }
      if (!database.transaction) throw new Error('CONFIG_APPLY_RESERVATION_TRANSACTION_REQUIRED');
      return database.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [owner]);
        const { rows: existing } = await tx.query<{ id: string }>(
          `SELECT id FROM ops_privileged_reservations
            WHERE kind = 'config_apply' AND owner = $1 AND finished_at IS NULL
              AND subject_ref IS NOT NULL
            ORDER BY started_at DESC LIMIT 2 FOR UPDATE`,
          [owner]
        );
        if (existing.length > 1) throw new Error('CONFIG_APPLY_RESERVATION_DUPLICATE');
        if (existing[0]) {
          await tx.query(
            `UPDATE ops_privileged_reservations SET heartbeat_at = now() WHERE id = $1`,
            [existing[0].id]
          );
          return { id: existing[0].id, created: false };
        }
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO ops_privileged_reservations (id, kind, owner)
           VALUES ($1, 'config_apply', $2) RETURNING id`,
          [id, owner]
        );
        if (!inserted.rows[0]) throw new Error('CONFIG_APPLY_RESERVATION_INSERT_FAILED');
        return { id: inserted.rows[0].id, created: true };
      });
    },
    async remove(id) {
      await database.query(
        `DELETE FROM ops_privileged_reservations WHERE id = $1 AND finished_at IS NULL`,
        [id]
      );
    },
    finish,
    reconcile: finish,
    async setSubjectRef(id, subjectRef) {
      await database.query(
        `UPDATE ops_privileged_reservations SET subject_ref = $2, heartbeat_at = now()
          WHERE id = $1 AND finished_at IS NULL`,
        [id, subjectRef]
      );
    },
    async markAmbiguous(id) {
      await database.query(
        `UPDATE ops_privileged_reservations SET ambiguous_at = COALESCE(ambiguous_at, now())
          WHERE id = $1 AND finished_at IS NULL`,
        [id]
      );
    },
    async heartbeat(id) {
      await database.query(
        `UPDATE ops_privileged_reservations SET heartbeat_at = now()
          WHERE id = $1 AND finished_at IS NULL`,
        [id]
      );
    },
    async countActive() {
      const { rows } = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ops_privileged_reservations WHERE finished_at IS NULL`
      );
      return Number(rows[0]?.count ?? '0');
    },
    async listActive(staleMs) {
      const { rows } = await database.query<Row>(
        `SELECT ${COLUMNS},
                (heartbeat_at < now() - ($1::double precision * interval '1 millisecond')) AS stale
           FROM ops_privileged_reservations
          WHERE finished_at IS NULL
          ORDER BY started_at`,
        [Math.min(staleMs, 3_000_000_000_000)]
      );
      return rows as Array<ReservationRow & { stale: boolean }>;
    }
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TERMINAL_CONFIG_STATES = ['COMPLETED', 'ROLLED_BACK', 'ROLLBACK_FAILED', 'CANCELLED', 'EXPIRED'];
const TERMINAL_SQL_STATUSES = ['succeeded', 'failed', 'cancelled', 'drifted', 'rolled_back'];

/** isTerminal for `reconcileTerminalRuns`: ops_config_runs / sql_executions reached a final state. */
export function createRunTerminalChecker(database: QueryDatabase) {
  return async (row: ReservationRow): Promise<boolean> => {
    if (!row.subjectRef || !UUID.test(row.subjectRef)) return false;
    if (row.kind === 'config_apply') {
      const { rows } = await database.query(
        `SELECT 1 FROM ops_config_runs WHERE run_id = $1 AND state = ANY($2::text[]) LIMIT 1`,
        [row.subjectRef, TERMINAL_CONFIG_STATES]
      );
      return rows.length > 0;
    }
    if (row.kind === 'sql_mutation') {
      const { rows } = await database.query(
        `SELECT 1 FROM sql_executions WHERE id = $1 AND status = ANY($2::text[]) LIMIT 1`,
        [row.subjectRef, TERMINAL_SQL_STATUSES]
      );
      return rows.length > 0;
    }
    return false;
  };
}
