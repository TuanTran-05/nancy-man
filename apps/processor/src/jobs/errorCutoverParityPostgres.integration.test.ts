import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import type { OpsRuntimeDatabase } from '../../../../packages/db/src/opsSchemaAdmission.js';
import { backfillErrorWindow, type BackfillDirection } from './errorBackfill.js';
import { compareErrorParity, type ErrorWatermark } from './errorCutoverParity.js';

// Real PostgreSQL, OM-27c. Only the shared test cluster and a private orch_om27c_* DB are accepted.
//   OM27C_TEST_ADMIN_URL=postgres://deploy@127.0.0.1:56471/postgres OM27C_TEST_DATABASE_NAME=orch_om27c_x
const adminUrl = process.env.OM27C_TEST_ADMIN_URL;
const databaseName = process.env.OM27C_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM27C_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om27c_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM27C_TEST_DATABASE_NAME must match orch_om27c_*');
  }
}

const OWNER_ROLE = 'orch_om27c_owner';
const bigBudget = 1_000_000_000;
const zeros = {
  ok: true,
  missing: 0,
  unexpected: 0,
  stateMismatch: 0,
  hashMismatch: 0
};

describe.skipIf(!adminUrl)('OM-27c error-store parity (real PostgreSQL)', () => {
  let admin: Client;
  let owner: Client;
  let pool: Pool;
  let counter = 0;

  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await owner.query(sql, parameters)).rows as T[];

  const database = (): OpsRuntimeDatabase => ({
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
      rows: (await pool.query(sql, [...parameters])).rows as T[]
    }),
    transaction: async <T>(operation: Parameters<OpsRuntimeDatabase['transaction']>[0]) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await operation({
          query: async <R>(sql: string, parameters: readonly unknown[] = []) => ({
            rows: (await client.query(sql, [...parameters])).rows as R[]
          })
        } as never);
        await client.query('COMMIT');
        return result as T;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
  });

  const clientId = randomUUID();
  const issueId = randomUUID();
  const zeroIssueId = randomUUID();
  const hash = 'b'.repeat(64);
  const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}`;
  const window = (n: number) => ({
    from: `${day(n)}T00:00:00.000Z`,
    to: `${day(n + 1)}T00:00:00.000Z`
  });
  const watermark = (n: number): ErrorWatermark => ({
    epoch: '1',
    envelopesThrough: `${day(n)}T23:59:59.999Z`,
    occurrencesThrough: `${day(n)}T23:59:59.999Z`,
    capturedAt: `${day(n + 1)}T00:00:00.000Z`
  });
  const compare = (n: number, direction: BackfillDirection = 'legacy-to-daily', extra = {}) =>
    compareErrorParity({
      database: database(),
      watermark: watermark(n),
      direction,
      from: window(n).from,
      ...extra
    });
  async function backfill(
    n: number,
    direction: BackfillDirection = 'legacy-to-daily',
    from = window(n).from
  ) {
    for (let guard = 0; guard < 10; guard += 1) {
      const result = await backfillErrorWindow({
        database: database(),
        from,
        to: window(n).to,
        maxRows: 1000,
        maxWalBytes: bigBudget,
        direction,
        signal: new AbortController().signal
      });
      if (result.done) return;
    }
    throw new Error('backfill did not finish');
  }

  async function seedLegacy(receivedAt: string, issue = issueId) {
    counter += 1;
    const envelopeId = randomUUID();
    const eventId = randomUUID();
    const eventKey = `evt-${String(counter).padStart(8, '0')}`;
    const idem = `idem-key-${String(counter).padStart(10, '0')}`;
    await q(
      `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash) VALUES ($1, $2, $3, $4)`,
      [clientId, idem, eventKey, hash]
    );
    await q(
      `INSERT INTO ingest_envelopes (id, received_at, ingest_client_id, idempotency_key, event_id, source, payload, payload_hash)
       VALUES ($1, $2, $3, $4, $5, 'api', $6::jsonb, $7)`,
      [envelopeId, receivedAt, clientId, idem, eventKey, JSON.stringify({ n: counter }), hash]
    );
    await q(
      `INSERT INTO ingest_processing (envelope_id, envelope_received_at, received_at, state, attempt_count)
       VALUES ($1, $2, $2, 'processed', 1)`,
      [envelopeId, receivedAt]
    );
    await q(
      `INSERT INTO error_events (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source, severity, safe_message)
       VALUES ($1, $2, $2, $3, $4, $5, 'api', 'high', 'boom')`,
      [eventId, receivedAt, eventKey, issue, clientId]
    );
    return { envelopeId, eventId, idem };
  }

  // V2 raw tables are append-only; tests that tamper with them lift the trigger for one statement.
  async function tamperV2(table: string, trigger: string, sql: string, parameters: unknown[]) {
    await q(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    try {
      await q(sql, parameters);
    } finally {
      await q(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
  }

  async function tamperLegacy(table: string, trigger: string, sql: string, parameters: unknown[]) {
    await q(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    try {
      await q(sql, parameters);
    } finally {
      await q(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const found = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER_ROLE]);
    if (found.rowCount === 0) await admin.query(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    owner = new Client({ connectionString: url.toString() });
    await owner.connect();
    await owner.query(`SET ROLE ${OWNER_ROLE}`);
    pool = new Pool({ connectionString: url.toString(), max: 6 });
    pool.on('connect', (client) => {
      void client.query(`SET ROLE ${OWNER_ROLE}`);
    });
    await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await owner.query(sql, [...parameters])).rows as T[]
      })
    });
    await q(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name) VALUES ($1, 'om27c-client', 'server', 'svc')`,
      [clientId]
    );
    // occurrence_count is large for the shared issue so only the dedicated issue test trips that check.
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, first_seen_at, last_seen_at, occurrence_count)
       VALUES ($1, 'fp-om27c', 'title', 'api', 'high', now(), now(), 100000),
              ($2, 'fp-om27c-zero', 'zero', 'api', 'high', now(), now(), 0)`,
      [issueId, zeroIssueId]
    );
    await q(
      `CREATE TABLE IF NOT EXISTS ingest_envelopes_202611 PARTITION OF ingest_envelopes
         FOR VALUES FROM ('2026-11-01') TO ('2026-12-01')`
    ).catch(() => undefined);
    await q(
      `CREATE TABLE IF NOT EXISTS error_events_202611 PARTITION OF error_events
         FOR VALUES FROM ('2026-11-01') TO ('2026-12-01')`
    ).catch(() => undefined);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await owner?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`).catch(() => undefined);
    await admin?.end();
  });

  it('a faithful backfill is in parity in both directions', async () => {
    await seedLegacy(`${day(2)}T01:00:00.000Z`);
    await seedLegacy(`${day(2)}T05:00:00.000Z`);
    await backfill(2);
    expect(await compare(2)).toEqual(zeros);
    expect(await compare(2, 'daily-to-legacy')).toEqual(zeros);
  });

  it('equalCountsWithDifferentIdFailsParity: same counts, one event carries another id', async () => {
    await seedLegacy(`${day(3)}T01:00:00.000Z`);
    await seedLegacy(`${day(3)}T02:00:00.000Z`);
    await backfill(3);
    expect(await compare(3)).toEqual(zeros);
    const [row] = await q<{ id: string }>(
      `SELECT id::text AS id FROM error_events_v2 WHERE first_indexed_at >= $1 ORDER BY first_indexed_at LIMIT 1`,
      [window(3).from]
    );
    await tamperV2(
      'error_events_v2',
      'error_events_v2_append_only',
      'UPDATE error_events_v2 SET id = $1 WHERE id = $2',
      [randomUUID(), row!.id]
    );
    const counts = await q<{ legacy: string; v2: string }>(
      `SELECT (SELECT count(*) FROM error_events WHERE received_at >= $1 AND received_at < $2)::text AS legacy,
              (SELECT count(*) FROM error_events_v2 WHERE first_indexed_at >= $1 AND first_indexed_at < $2)::text AS v2`,
      [window(3).from, window(3).to]
    );
    expect(counts[0]!.legacy).toBe(counts[0]!.v2);
    expect(await compare(3)).toMatchObject({
      ok: false,
      missing: 1,
      unexpected: 1,
      stateMismatch: 0,
      hashMismatch: 0
    });
  });

  it('a changed first_indexed_at is detected even though the counts are equal', async () => {
    await seedLegacy(`${day(4)}T01:00:00.000Z`);
    await backfill(4);
    await tamperV2(
      'error_events_v2',
      'error_events_v2_append_only',
      `UPDATE error_events_v2 SET first_indexed_at = first_indexed_at + interval '1 minute' WHERE first_indexed_at >= $1 AND first_indexed_at < $2`,
      [window(4).from, window(4).to]
    );
    expect(await compare(4)).toMatchObject({ ok: false, missing: 1, unexpected: 1 });
  });

  it('a changed column is a hash mismatch; a changed claim state is a state mismatch', async () => {
    const { envelopeId } = await seedLegacy(`${day(5)}T01:00:00.000Z`);
    await backfill(5);
    await tamperV2(
      'error_events_v2',
      'error_events_v2_append_only',
      `UPDATE error_events_v2 SET safe_message = 'tampered' WHERE first_indexed_at >= $1 AND first_indexed_at < $2`,
      [window(5).from, window(5).to]
    );
    expect(await compare(5)).toMatchObject({
      ok: false,
      hashMismatch: 1,
      stateMismatch: 0,
      missing: 0,
      unexpected: 0
    });
    await q(
      `UPDATE ingest_processing_v2 SET state = 'claimed', claimed_by = 'worker-x' WHERE envelope_id = $1`,
      [envelopeId]
    );
    expect(await compare(5)).toMatchObject({ ok: false, hashMismatch: 1, stateMismatch: 1 });
  });

  it('a processing row present on one side only is a state mismatch', async () => {
    const { envelopeId } = await seedLegacy(`${day(6)}T01:00:00.000Z`);
    await backfill(6);
    await q(`DELETE FROM ingest_processing_v2 WHERE envelope_id = $1`, [envelopeId]);
    expect(await compare(6)).toMatchObject({ ok: false, stateMismatch: 1, missing: 0 });
  });

  it('an ACKed dedup key with no payload anywhere fails; a dead letter pointing at nothing fails', async () => {
    await seedLegacy(`${day(7)}T01:00:00.000Z`);
    await backfill(7);
    expect(await compare(7)).toEqual(zeros);
    await q(
      `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash, accepted_at)
       VALUES ($1, 'idem-orphan-0000001', 'evt-orphan-1', $2, $3)`,
      [clientId, hash, `${day(7)}T03:00:00.000Z`]
    );
    expect(await compare(7)).toMatchObject({ ok: false, missing: 1 });
    await q(
      `INSERT INTO ingest_dead_letters (id, envelope_id, received_at, failure_code, payload) VALUES ($1, $2, $3, 'X', '{}'::jsonb)`,
      [randomUUID(), randomUUID(), `${day(7)}T04:00:00.000Z`]
    );
    expect(await compare(7)).toMatchObject({ ok: false, missing: 1, stateMismatch: 1 });
  });

  it('an issue counting fewer occurrences than the target store holds is a state mismatch', async () => {
    await seedLegacy(`${day(8)}T01:00:00.000Z`, zeroIssueId);
    await backfill(8);
    expect(await compare(8)).toMatchObject({
      ok: false,
      stateMismatch: 1,
      missing: 0,
      unexpected: 0
    });
    await q('UPDATE error_issues SET occurrence_count = 5 WHERE id = $1', [zeroIssueId]);
    expect(await compare(8)).toEqual(zeros);
  });

  it('an issue last-seen timestamp behind a stored occurrence is a state mismatch', async () => {
    await seedLegacy(`${day(12)}T03:00:00.000Z`);
    await backfill(12);
    await q('UPDATE error_issues SET last_seen_at = $2 WHERE id = $1', [
      issueId,
      `${day(12)}T02:59:59.000Z`
    ]);
    expect(await compare(12)).toMatchObject({ ok: false, stateMismatch: 1 });
  });

  it('an alert outbox row cannot be both delivered and failed', async () => {
    await seedLegacy(`${day(13)}T04:00:00.000Z`);
    await backfill(13);
    await q('UPDATE error_issues SET last_seen_at = $2 WHERE id = $1', [
      issueId,
      `${day(13)}T23:59:59.000Z`
    ]);
    await q(
      `INSERT INTO alert_deliveries (id, issue_id, delivery_kind, notification_channel, dedup_key, delivered_at, failed_at, failure_code)
       VALUES ($1, $2, 'new', 'zalo', 'om27c-invalid-terminal-state', now(), now(), 'FAILED')`,
      [randomUUID(), issueId]
    );
    expect(await compare(13)).toMatchObject({ ok: false, stateMismatch: 1 });
    await q('DELETE FROM alert_deliveries WHERE dedup_key = $1', ['om27c-invalid-terminal-state']);
  });

  it('rejects a watermark from a different schema epoch', async () => {
    await seedLegacy(`${day(14)}T05:00:00.000Z`);
    await backfill(14);
    await q('UPDATE error_issues SET last_seen_at = $2 WHERE id = $1', [
      issueId,
      `${day(14)}T23:59:59.000Z`
    ]);
    expect(
      await compareErrorParity({
        database: database(),
        watermark: { ...watermark(14), epoch: '2' },
        direction: 'legacy-to-daily',
        from: window(14).from
      })
    ).toMatchObject({ ok: false, stateMismatch: 1 });
  });

  it('rows that cannot land in a missing target partition fail with partitions-missing', async () => {
    await seedLegacy(`${day(9)}T01:00:00.000Z`); // never backfilled: no V2 partition for this day
    expect(await compare(9)).toMatchObject({ ok: false });
  });

  it('a blocked store reports timeout, never ok', async () => {
    await seedLegacy(`${day(10)}T01:00:00.000Z`);
    await backfill(10);
    const blocker = new Client({
      connectionString: `${new URL(adminUrl!).protocol}//deploy@127.0.0.1:56471/${databaseName}`
    });
    await blocker.connect();
    await blocker.query(`SET ROLE ${OWNER_ROLE}`);
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE error_events_v2 IN ACCESS EXCLUSIVE MODE');
    try {
      const started = Date.now();
      expect(await compare(10, 'legacy-to-daily', { timeoutMs: 300 })).toMatchObject({
        ok: false
      });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect(await compare(10)).toEqual(zeros);
  });

  it('boundary: events past the watermark are outside the check (delta not yet copied is not a mismatch)', async () => {
    await seedLegacy(`${day(11)}T01:00:00.000Z`);
    await backfill(11);
    await seedLegacy(`${day(11)}T20:00:00.000Z`); // arrives after the backfill: not copied yet
    expect(await compare(11)).toMatchObject({ ok: false, missing: 2 }); // envelope + event, inside the watermark
    const early = {
      ...watermark(11),
      envelopesThrough: `${day(11)}T12:00:00.000Z`,
      occurrencesThrough: `${day(11)}T12:00:00.000Z`
    };
    expect(
      await compareErrorParity({
        database: database(),
        watermark: early,
        direction: 'legacy-to-daily',
        from: window(11).from
      })
    ).toEqual(zeros);

    await backfill(11, 'legacy-to-daily', `${day(11)}T12:00:00.000Z`);
    expect(await compare(11)).toEqual(zeros);
  });

  it('daily-to-legacy includes an occurrence before the watermark even when indexed after it', async () => {
    const { eventId } = await seedLegacy(`${day(15)}T11:00:00.000Z`);
    await backfill(15);
    await tamperV2(
      'error_events_v2',
      'error_events_v2_append_only',
      'UPDATE error_events_v2 SET first_indexed_at = $2 WHERE id = $1',
      [eventId, `${day(15)}T20:00:00.000Z`]
    );
    await tamperLegacy(
      'error_events',
      'error_events_append_only',
      'DELETE FROM error_events WHERE id = $1',
      [eventId]
    );

    const result = await compareErrorParity({
      database: database(),
      watermark: {
        ...watermark(15),
        occurrencesThrough: `${day(15)}T12:00:00.000Z`
      },
      direction: 'daily-to-legacy',
      from: window(15).from
    });
    expect(result).toMatchObject({ ok: false, missing: 1, unexpected: 0 });
  });

  it('bounds the whole multi-query comparison by timeoutMs', async () => {
    const base = database();
    const delayedDatabase = {
      query: base.query,
      transaction: async (operation: (tx: { query: typeof base.query }) => Promise<unknown>) =>
        base.transaction((tx) =>
          operation({
            query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
              if (sql !== 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY') {
                await tx.query('SELECT pg_sleep(0.15)');
              }
              return tx.query<T>(sql, [...parameters]);
            }
          } as never)
        )
    } as unknown as OpsRuntimeDatabase;
    const started = performance.now();

    const result = await compareErrorParity({
      database: delayedDatabase,
      watermark: watermark(16),
      direction: 'legacy-to-daily',
      from: window(16).from,
      timeoutMs: 200
    });

    expect(result).toMatchObject({ ok: false });
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
