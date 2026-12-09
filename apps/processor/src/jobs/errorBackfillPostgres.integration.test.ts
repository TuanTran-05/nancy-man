import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import type { OpsRuntimeDatabase } from '../../../../packages/db/src/opsSchemaAdmission.js';
import { backfillErrorWindow } from './errorBackfill.js';

// Real PostgreSQL, OM-27b. Only the shared test cluster and a private orch_om27b_* DB are accepted.
//   OM27B_TEST_ADMIN_URL=postgres://deploy@127.0.0.1:56471/postgres OM27B_TEST_DATABASE_NAME=orch_om27b_x
const adminUrl = process.env.OM27B_TEST_ADMIN_URL;
const databaseName = process.env.OM27B_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM27B_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om27b_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM27B_TEST_DATABASE_NAME must match orch_om27b_*');
  }
}

const OWNER_ROLE = 'orch_om27b_owner';
const FROM = '2026-11-20T00:00:00.000Z';
const TO = '2026-11-22T00:00:00.000Z';
const bigBudget = 1_000_000_000;

describe.skipIf(!adminUrl)('OM-27b resumable error backfill (real PostgreSQL)', () => {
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

  const run = (
    overrides: Partial<Parameters<typeof backfillErrorWindow>[0]> = {}
  ): ReturnType<typeof backfillErrorWindow> =>
    backfillErrorWindow({
      database: database(),
      from: FROM,
      to: TO,
      maxRows: 1000,
      maxWalBytes: bigBudget,
      direction: 'legacy-to-daily',
      signal: new AbortController().signal,
      ...overrides
    });

  const clientId = randomUUID();
  const issueId = randomUUID();
  const hash = 'b'.repeat(64);

  async function seedLegacy(receivedAt: string, source = 'api') {
    counter += 1;
    const envelopeId = randomUUID();
    const eventKey = `evt-${String(counter).padStart(8, '0')}`;
    const idem = `idem-key-${String(counter).padStart(10, '0')}`;
    await q(
      `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash)
       VALUES ($1, $2, $3, $4)`,
      [clientId, idem, eventKey, hash]
    );
    await q(
      `INSERT INTO ingest_envelopes (id, received_at, ingest_client_id, idempotency_key, event_id, source,
                                     payload, payload_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        envelopeId,
        receivedAt,
        clientId,
        idem,
        eventKey,
        source,
        JSON.stringify({ n: counter }),
        hash
      ]
    );
    await q(
      `INSERT INTO ingest_processing (envelope_id, envelope_received_at, received_at, state, attempt_count)
       VALUES ($1, $2, $2, 'processed', 1)`,
      [envelopeId, receivedAt]
    );
    await q(
      `INSERT INTO error_events (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source,
                                severity, safe_message)
       VALUES ($1, $2, $2, $3, $4, $5, $6, 'high', 'boom')`,
      [randomUUID(), receivedAt, eventKey, issueId, clientId, source]
    );
    return { envelopeId, eventKey };
  }

  const count = async (table: string) =>
    Number((await q<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`))[0]!.n);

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
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name) VALUES ($1, 'om27b-client', 'server', 'svc')`,
      [clientId]
    );
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, first_seen_at, last_seen_at)
       VALUES ($1, 'fp-om27b', 'title', 'api', 'high', now(), now())`,
      [issueId]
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

  it('backfillResumeKeepsFirstIndexAndLedger: resumes from the committed checkpoint without re-copying', async () => {
    const stamps = [
      '2026-11-20T01:00:00.000Z',
      '2026-11-20T02:00:00.000Z',
      '2026-11-20T03:00:00.000Z',
      '2026-11-21T04:00:00.000Z',
      '2026-11-21T05:00:00.000Z'
    ];
    for (const stamp of stamps) await seedLegacy(stamp);
    const ledgerBefore = await count('ingest_idempotency');

    const first = await run({ maxRows: 2 });
    expect(first.copied).toBe(2);
    expect(first.done).toBe(false);
    expect(first.cursor).not.toBeNull();

    const second = await run({ maxRows: 2 });
    expect(second.copied).toBeGreaterThan(0);
    let total = first.copied + second.copied;
    let last = second;
    for (let guard = 0; guard < 20 && !last.done; guard += 1) {
      last = await run({ maxRows: 2 });
      total += last.copied;
    }
    expect(last.done).toBe(true);
    // 5 envelopes + 5 events (processing rows ride with their envelope)
    expect(total).toBe(10);
    expect(await count('ingest_envelopes_v2')).toBe(5);
    expect(await count('ingest_processing_v2')).toBe(5);
    expect(await count('error_events_v2')).toBe(5);

    const rerun = await run();
    expect(rerun.copied).toBe(0);
    expect(rerun.done).toBe(true);

    const rows = await q<{ received_at: Date; first_indexed_at: Date }>(
      'SELECT received_at, first_indexed_at FROM ingest_envelopes_v2'
    );
    for (const row of rows)
      expect(row.first_indexed_at.toISOString()).toBe(row.received_at.toISOString());
    const events = await q<{ received_at: Date; first_indexed_at: Date }>(
      'SELECT received_at, first_indexed_at FROM error_events_v2'
    );
    for (const row of events)
      expect(row.first_indexed_at.toISOString()).toBe(row.received_at.toISOString());
    // Legacy rows kept, ledger untouched (no new ACKs).
    expect(await count('ingest_envelopes')).toBe(5);
    expect(await count('error_events')).toBe(5);
    expect(await count('ingest_idempotency')).toBe(ledgerBefore);
    // Payload copied intact.
    const diff = await q(
      `SELECT 1 FROM ingest_envelopes l JOIN ingest_envelopes_v2 v ON v.id = l.id
       WHERE l.payload <> v.payload OR l.payload_hash <> v.payload_hash OR l.event_id <> v.event_id`
    );
    expect(diff).toHaveLength(0);
  });

  it('walBudgetPauses: stops after a chunk once the WAL budget is spent and keeps the checkpoint', async () => {
    await seedLegacy('2026-11-20T10:00:00.000Z');
    await seedLegacy('2026-11-20T11:00:00.000Z');
    const paused = await run({
      from: '2026-11-20T09:00:00.000Z',
      to: '2026-11-20T12:00:00.000Z',
      maxWalBytes: 1
    });
    expect(paused.done).toBe(false);
    expect(paused.copied).toBeGreaterThan(0);
    expect(paused.copied).toBeLessThan(4);
    const resumed = await run({ from: '2026-11-20T09:00:00.000Z', to: '2026-11-20T12:00:00.000Z' });
    expect(paused.copied + resumed.copied).toBe(4);
    expect(resumed.done).toBe(true);
  });

  it('stops without copying when the signal is already aborted', async () => {
    await seedLegacy('2026-11-20T13:00:00.000Z');
    const controller = new AbortController();
    controller.abort();
    const before = await count('ingest_envelopes_v2');
    const result = await run({
      from: '2026-11-20T12:30:00.000Z',
      to: '2026-11-20T14:00:00.000Z',
      signal: controller.signal
    });
    expect(result.copied).toBe(0);
    expect(result.done).toBe(false);
    expect(await count('ingest_envelopes_v2')).toBe(before);
  });

  it('two concurrent workers on one window copy every row exactly once', async () => {
    for (let index = 0; index < 4; index += 1) {
      await seedLegacy(`2026-11-21T1${index}:00:00.000Z`);
    }
    const window = { from: '2026-11-21T09:30:00.000Z', to: '2026-11-21T20:00:00.000Z' };
    const before = await count('ingest_envelopes_v2');
    const results = await Promise.all([
      run({ ...window, maxRows: 3 }),
      run({ ...window, maxRows: 3 })
    ]);
    let copied = results[0].copied + results[1].copied;
    for (let guard = 0; guard < 20; guard += 1) {
      const next = await run({ ...window, maxRows: 3 });
      copied += next.copied;
      if (next.done) break;
    }
    expect(copied).toBe(8);
    expect(await count('ingest_envelopes_v2')).toBe(before + 4);
  });

  it('daily-to-legacy copies back and skips sources the legacy schema cannot hold', async () => {
    await q(`SELECT ensure_ops_daily_partitions(DATE '2026-11-25', DATE '2026-11-25')`);
    const stamp = '2026-11-25T08:00:00.000Z';
    for (const [source, key] of [
      ['api', 'dl-api-000001'],
      ['deployment', 'dl-dep-000001']
    ] as const) {
      const id = randomUUID();
      const idem = `idem-dl-${key}-0000`;
      await q(
        `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash)
         VALUES ($1, $2, $3, $4)`,
        [clientId, idem, key, hash]
      );
      await q(
        `INSERT INTO ingest_envelopes_v2 (id, received_at, first_indexed_at, ingest_client_id, idempotency_key,
                                          event_id, source, payload, payload_hash)
         VALUES ($1, $2, $2, $3, $4, $5, $6, '{}'::jsonb, $7)`,
        [id, stamp, clientId, idem, key, source, hash]
      );
    }
    const result = await run({
      from: '2026-11-25T00:00:00.000Z',
      to: '2026-11-26T00:00:00.000Z',
      direction: 'daily-to-legacy'
    });
    expect(result.done).toBe(true);
    expect(result.copied).toBe(1);
    expect(result.skipped).toBe(1);
    const legacy = await q<{ source: string }>(
      `SELECT source FROM ingest_envelopes WHERE received_at = $1`,
      [stamp]
    );
    expect(legacy.map((row) => row.source)).toEqual(['api']);
  });

  it('verifies row checksums for events whose occurred_at differs from received_at', async () => {
    await q(`SELECT ensure_ops_daily_partitions(DATE '2026-11-27', DATE '2026-11-27')`);
    const eventId = randomUUID();
    const key = 'evt-checksum-0001';
    await q(
      `INSERT INTO error_events (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source,
                                severity, safe_message)
       VALUES ($1, '2026-11-27T09:00:00Z', '2026-11-27T10:00:00Z', $2, $3, $4, 'api', 'high', 'original')`,
      [eventId, key, issueId, clientId]
    );
    // A diverging copy already sits in V2 (same id, first_indexed_at = received_at): the copy is skipped by
    // ON CONFLICT, so only the checksum can notice. It must throw and leave the checkpoint untouched.
    await q(
      `INSERT INTO error_events_v2 (id, occurred_at, received_at, first_indexed_at, event_id, issue_id,
                                    ingest_client_id, source, severity, safe_message)
       VALUES ($1, '2026-11-27T09:00:00Z', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z', $2, $3, $4,
               'api', 'high', 'TAMPERED')`,
      [eventId, key, issueId, clientId]
    );
    const window = { from: '2026-11-27T00:00:00.000Z', to: '2026-11-28T00:00:00.000Z' };
    await expect(run(window)).rejects.toThrow('OPS_BACKFILL_CHECKSUM_MISMATCH');
    const cp = await q<{ cursor_ts: Date | null; copied: string }>(
      `SELECT cursor_ts, copied::text FROM ops_error_backfill_checkpoint
        WHERE stream = 'events' AND direction = 'legacy-to-daily' AND window_from = $1`,
      [window.from]
    );
    expect(cp.every((row) => row.cursor_ts === null && row.copied === '0')).toBe(true);
  });

  it('a clean event with occurred_at != received_at copies with first_indexed_at = received_at', async () => {
    await q(`SELECT ensure_ops_daily_partitions(DATE '2026-11-28', DATE '2026-11-28')`);
    const eventId = randomUUID();
    await q(
      `INSERT INTO error_events (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source,
                                severity, safe_message)
       VALUES ($1, '2026-11-28T09:00:00Z', '2026-11-28T10:00:00Z', 'evt-checksum-0002', $2, $3, 'api', 'high', 'ok')`,
      [eventId, issueId, clientId]
    );
    const result = await run({ from: '2026-11-28T00:00:00.000Z', to: '2026-11-29T00:00:00.000Z' });
    expect(result).toMatchObject({ copied: 1, done: true });
    const rows = await q<{ first_indexed_at: Date }>(
      'SELECT first_indexed_at FROM error_events_v2 WHERE id = $1',
      [eventId]
    );
    expect(rows[0]!.first_indexed_at.toISOString()).toBe('2026-11-28T10:00:00.000Z');
    // And back again (daily -> legacy) keeps occurred_at / received_at intact and checksums clean.
    const back = await run({
      from: '2026-11-28T00:00:00.000Z',
      to: '2026-11-29T00:00:00.000Z',
      direction: 'daily-to-legacy'
    });
    expect(back.done).toBe(true);
  });

  it('backs off immediately when another worker holds the direction lock', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        'edutrack-ops-error-backfill:legacy-to-daily'
      ]);
      const started = Date.now();
      const result = await run({
        from: '2026-11-20T00:00:00.000Z',
        to: '2026-11-30T00:00:00.000Z'
      });
      expect(result).toMatchObject({ copied: 0, done: false });
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('rejects an unusable window or budget before touching data', async () => {
    await expect(run({ from: TO, to: FROM })).rejects.toThrow('OPS_BACKFILL_INVALID_INPUT');
    await expect(run({ maxRows: 0 })).rejects.toThrow('OPS_BACKFILL_INVALID_INPUT');
    await expect(run({ maxWalBytes: -1 })).rejects.toThrow('OPS_BACKFILL_INVALID_INPUT');
  });
});
