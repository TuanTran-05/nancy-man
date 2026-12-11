import { createHash, randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type {
  LogBatchAck,
  LogRecord,
  LogSegment
} from '../../../../../packages/contracts/src/opsLogs.js';
import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import { createIngestOnlyApi } from '../../ingestApp.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { signServerIngestRequest } from '../ingest/hmac.js';
import { PostgresNonceStore } from '../ingest/postgresNonceStore.js';
import { createLogBatchAcceptor, createLogBatchRouter } from './logBatchRoutes.js';
import { readLogQuota, type LogQuota } from './logQuota.js';
import {
  estimateRecordBytes,
  LogBatchRejection,
  PostgresLogBatchRepository
} from './postgresLogBatchRepository.js';

// Real PostgreSQL, OM-21b. Only the shared test cluster and a private orch_om21b_* DB are accepted.
//   OM21B_TEST_ADMIN_URL=postgres://deploy@127.0.0.1:56471/postgres OM21B_TEST_DATABASE_NAME=orch_om21b_x
const adminUrl = process.env.OM21B_TEST_ADMIN_URL;
const databaseName = process.env.OM21B_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM21B_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om21b_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM21B_TEST_DATABASE_NAME must match orch_om21b_*');
  }
}

const OWNER_ROLE = 'orch_om21b_owner';
const SECRET = 'integration-writer-secret';
const sha = (seed: string) => createHash('sha256').update(seed).digest('hex');
const defaultQuota = readLogQuota({});
const FREE = 50_000_000_000;

let counter = 0;
function record(overrides: Partial<LogRecord> = {}): LogRecord {
  counter += 1;
  return {
    id: sha(`rec-${counter}-${randomUUID()}`),
    occurredAt: new Date().toISOString(),
    sourceId: 'nginx-access',
    unit: 'nginx.service',
    severity: 'error',
    message: `integration message ${counter}`,
    self: false,
    ...overrides
  };
}
function segment(
  records: LogRecord[],
  position: number,
  overrides: Partial<LogSegment> = {}
): LogSegment {
  return {
    segmentId: sha(`seg-${position}-${records.map((r) => r.id).join(',')}`),
    sourceId: 'nginx-access',
    from: { kind: 'journal', bootId: 'boot-1', value: `s=${position}` },
    to: { kind: 'journal', bootId: 'boot-1', value: `s=${position + 1}` },
    records,
    ...overrides
  };
}

describe.skipIf(!adminUrl)('OM-21b log batch receiver (real PostgreSQL)', () => {
  let admin: Client;
  let owner: Client;
  let pool: Pool;
  let repository: PostgresLogBatchRepository;
  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await owner.query(sql, parameters)).rows as T[];
  const accept = (s: LogSegment, quota: LogQuota = defaultQuota, freeBytes = FREE) =>
    repository.acceptLogSegment({ segment: s, quota, freeBytes, receivedAt: new Date() });
  const usedBytes = async () =>
    Number(
      (
        await q<{ used: string }>(
          `SELECT coalesce(sum(pg_total_relation_size(inhrelid)), 0)::text AS used
             FROM pg_inherits WHERE inhparent = 'log_events'::regclass`
        )
      )[0]!.used
    );
  const rows = async (table: string) =>
    Number((await q<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`))[0]!.n);

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER_ROLE]);
    if (role.rowCount === 0) await admin.query(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    owner = new Client({ connectionString: url.toString() });
    await owner.connect();
    await owner.query(`SET ROLE ${OWNER_ROLE}`);
    const sup = await q<{ rolsuper: boolean }>(
      'SELECT rolsuper FROM pg_roles WHERE rolname = current_user'
    );
    expect(sup[0]!.rolsuper).toBe(false);
    await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await owner.query(sql, [...parameters])).rows as T[]
      })
    });
    pool = new Pool({ connectionString: url.toString(), max: 8 });
    pool.on('connect', (client) => {
      void client.query(`SET ROLE ${OWNER_ROLE}`);
    });
    repository = new PostgresLogBatchRepository(createPoolDatabase(pool as never));
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await owner?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`).catch(() => undefined);
    await admin?.end();
  });

  beforeEach(async () => {
    await q('TRUNCATE log_events, log_gaps, logagent_cursors, log_quota_reservations');
    await q(`UPDATE ops_feature_flags SET enabled = true WHERE key = 'log_ingest'`);
    repository = new PostgresLogBatchRepository(createPoolDatabase(pool as never));
  });

  it('hardQuotaAndSpillStop: a concurrent first send and replay both get the same stored ACK, stored once', async () => {
    const first = segment([record(), record({ severity: 'warning' })], 1);
    const results = await Promise.all([accept(first), accept(first)]);
    const storedAck: LogBatchAck = {
      segmentId: first.segmentId,
      disposition: 'stored',
      committedThrough: first.to,
      storedCount: 2,
      gapCount: 0
    };
    expect(results).toEqual([storedAck, storedAck]);
    expect(await rows('log_events')).toBe(2);
    const [cursor] = await q<{ last_segment_id: string }>(
      'SELECT last_segment_id FROM logagent_cursors'
    );
    expect(cursor!.last_segment_id).toBe(first.segmentId);
    expect(await q('SELECT 1 FROM log_quota_reservations WHERE released_at IS NULL')).toHaveLength(
      0
    );
  });

  it('hardQuotaAndSpillStop: with quota and spill full the segment is dropped-recorded and the gap count stays 1 on replay', async () => {
    const used = await usedBytes();
    const full: LogQuota = { ...defaultQuota, softBytes: 1_000, hardBytes: used, spillBytes: 100 };
    const dropped = segment([record({ severity: 'critical' })], 1);
    const ack = await accept(dropped, full);
    expect(ack.disposition).toBe('dropped-recorded');
    expect(ack).toMatchObject({ storedCount: 0, gapCount: 1, committedThrough: dropped.to });
    expect(await rows('log_events')).toBe(0);
    const replay = await accept(dropped, full);
    expect(replay).toEqual(ack);
    const gaps = await q<{ count: string; reason: string }>(
      'SELECT count::text, reason FROM log_gaps'
    );
    expect(gaps).toEqual([{ count: '1', reason: 'quota' }]);
  });

  it('spill: critical overflows past hard up to spill, but error does not', async () => {
    const used = await usedBytes();
    const spill: LogQuota = {
      ...defaultQuota,
      softBytes: used,
      hardBytes: used,
      spillBytes: 100_000
    };
    const ack = await accept(
      segment([record({ severity: 'error' }), record({ severity: 'critical' })], 1),
      spill
    );
    expect(ack).toMatchObject({ disposition: 'stored', storedCount: 1, gapCount: 1 });
    const stored = await q<{ severity: string }>('SELECT severity FROM log_events');
    expect(stored).toEqual([{ severity: 'critical' }]);
  });

  it('a full gap table answers 503, rolls back the segment and leaves the cursor where it was', async () => {
    const used = await usedBytes();
    const full: LogQuota = { ...defaultQuota, softBytes: 1_000, hardBytes: used, spillBytes: 100 };
    const capped = new PostgresLogBatchRepository(createPoolDatabase(pool as never), {
      gapRowCap: 1
    });
    const one = segment([record({ severity: 'critical' })], 1);
    const two = segment([record({ severity: 'critical' })], 2);
    await capped.acceptLogSegment({
      segment: one,
      quota: full,
      freeBytes: FREE,
      receivedAt: new Date()
    });
    const rejection = await capped
      .acceptLogSegment({ segment: two, quota: full, freeBytes: FREE, receivedAt: new Date() })
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(LogBatchRejection);
    expect(rejection).toMatchObject({ status: 503, code: 'LOG_GAP_CAP_REACHED' });
    const [cursor] = await q<{ last_segment_id: string }>(
      'SELECT last_segment_id FROM logagent_cursors'
    );
    expect(cursor!.last_segment_id).toBe(one.segmentId);
    expect(await rows('log_gaps')).toBe(1);
  });

  it('a mixed-severity segment gets an exact stored/gap ACK', async () => {
    const used = await usedBytes();
    const quota: LogQuota = {
      ...defaultQuota,
      softBytes: used,
      hardBytes: used + 1_000_000,
      spillBytes: 1_000_000
    };
    const mixed = segment(
      [
        record({ severity: 'info' }),
        record({ severity: 'error' }),
        record({ severity: 'critical' }),
        record({ severity: 'warning' })
      ],
      1
    );
    const ack = await accept(mixed, quota);
    expect(ack).toMatchObject({ disposition: 'stored', storedCount: 2, gapCount: 2 });
    expect(
      (await q<{ severity: string }>('SELECT severity FROM log_events ORDER BY severity')).map(
        (r) => r.severity
      )
    ).toEqual(['critical', 'error']);
    expect(await q<{ count: string }>('SELECT count::text FROM log_gaps')).toEqual([
      { count: '2' }
    ]);
  });

  it('free-space tiers at the real boundaries (4 GB low classes, 2.5 GB warning, reserve stop)', async () => {
    const notice = (position: number) => segment([record({ severity: 'notice' })], position);
    expect((await accept(notice(1), defaultQuota, 4_000_000_000)).storedCount).toBe(1);
    expect((await accept(notice(2), defaultQuota, 3_999_999_999)).storedCount).toBe(0);
    const warning = (position: number) => segment([record({ severity: 'warning' })], position);
    expect((await accept(warning(3), defaultQuota, 2_500_000_000)).storedCount).toBe(1);
    expect((await accept(warning(4), defaultQuota, 2_499_999_999)).storedCount).toBe(0);
    const critical = segment([record({ severity: 'critical' })], 5);
    expect(
      (await accept(critical, defaultQuota, defaultQuota.reserveBytes + 100)).storedCount
    ).toBe(0);
    expect(
      (await accept(segment([record({ severity: 'critical' })], 6), defaultQuota, 2_500_000_000))
        .storedCount
    ).toBe(1);
  });

  it('open reservations count against the headroom once; committed ones are not added again; expired ones are reaped', async () => {
    const used = await usedBytes();
    const quota: LogQuota = {
      ...defaultQuota,
      softBytes: used + 10_000,
      hardBytes: used + 10_000,
      spillBytes: 0
    };
    await q(
      `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner, expires_at)
       VALUES ('other-writer', 0, 1000000, 'test', now() + interval '5 minutes')`
    );
    expect((await accept(segment([record()], 1), quota)).storedCount).toBe(0);
    await q(`UPDATE log_quota_reservations SET expires_at = now() - interval '1 minute'`);
    expect((await accept(segment([record()], 2), quota)).storedCount).toBe(1);
    expect(
      await q('SELECT release_reason FROM log_quota_reservations ORDER BY created_at')
    ).toEqual([{ release_reason: 'expired' }, { release_reason: 'committed' }]);
    // After commit the rows are in the table size, not in an open reservation: nothing is counted twice.
    expect(await q('SELECT 1 FROM log_quota_reservations WHERE released_at IS NULL')).toHaveLength(
      0
    );
  });

  it('serialises concurrent segments from different connections without losing or duplicating records', async () => {
    const segments = Array.from({ length: 6 }, (_, index) =>
      segment([record(), record({ severity: 'critical' })], 10 + index, {
        sourceId: 'nginx-access'
      })
    );
    const acks = await Promise.all(segments.map((s) => accept(s)));
    expect(acks.every((ack) => ack.disposition === 'stored' && ack.storedCount === 2)).toBe(true);
    expect(await rows('log_events')).toBe(12);
    expect(await q('SELECT 1 FROM log_quota_reservations WHERE released_at IS NULL')).toHaveLength(
      0
    );
  });

  it('a replay of the last segment returns the original ACK even after the quota has since filled up', async () => {
    const original = segment([record({ severity: 'critical' })], 1);
    const ack = await accept(original);
    expect(ack).toMatchObject({ disposition: 'stored', storedCount: 1 });
    const used = await usedBytes();
    const full: LogQuota = { ...defaultQuota, softBytes: 1_000, hardBytes: used, spillBytes: 100 };
    expect(await accept(original, full)).toEqual(ack);
    expect(await rows('log_gaps')).toBe(0);
    expect(await rows('log_events')).toBe(1);
  });

  it('eight concurrent copies of one segment store its records exactly once', async () => {
    const same = segment(
      [record(), record({ severity: 'critical' }), record({ severity: 'warning' })],
      1
    );
    const acks = await Promise.all(Array.from({ length: 8 }, () => accept(same)));
    for (const ack of acks) expect(ack).toEqual(acks[0]);
    expect(await rows('log_events')).toBe(3);
  });

  it('the store-wide lock keeps concurrent segments from different sources inside one shared headroom', async () => {
    const used = await usedBytes();
    const probe = record();
    const quota: LogQuota = {
      ...defaultQuota,
      softBytes: used,
      hardBytes: used + Math.round(estimateRecordBytes(probe) * 1.5),
      spillBytes: 0
    };
    const acks = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        accept(
          segment([record({ sourceId: `src-${index}` })], 30 + index, { sourceId: `src-${index}` }),
          quota
        )
      )
    );
    // Only room for one record: every later segment sees the earlier commit (or its reservation).
    expect(acks.reduce((sum, ack) => sum + ack.storedCount, 0)).toBe(1);
    expect(await rows('log_events')).toBe(1);
  });

  it('replays of an older segment do not duplicate records', async () => {
    const a = segment([record()], 1);
    const b = segment([record()], 2);
    await accept(a);
    await accept(b);
    await accept(a);
    expect(await rows('log_events')).toBe(2);
  });

  it('F2: a message with NUL/control characters is stored sanitised (no 22021 poison pill) and the cursor advances', async () => {
    const accept2 = createLogBatchAcceptor({
      secret: async () => SECRET,
      nonceStore: new PostgresNonceStore(createPoolDatabase(pool as never)),
      sources: new Map([['nginx-access', { redaction: 'standard' as const }]]),
      quota: defaultQuota,
      repository,
      readFreeBytes: async () => FREE
    });
    const app = createIngestOnlyApi({
      ingest: {
        browser: { ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }),
          ingestBatch: async () => ({ status: 401, accepted: false as const, code: 'X' })
        },
        browserCorsOrigins: []
      },
      logsBatch: createLogBatchRouter({ accept: accept2 })
    });
    const s = segment([record({ message: 'bad\u0000byte \u0001 token=hunter2 end' })], 1);
    const raw = JSON.stringify(s);
    expect(raw).toContain('\\u0000'); // the wire body really carries the escaped NUL
    const timestamp = new Date().toISOString();
    const nonce = 'nul-nonce-0000000001';
    const response = await request(app)
      .post('/internal/v1/logs/batch')
      .set('content-type', 'application/json')
      .set('X-Ops-Key-Id', 'ops-log-writer-v1')
      .set('X-Ops-Timestamp', timestamp)
      .set('X-Ops-Nonce', nonce)
      .set(
        'X-Ops-Signature',
        signServerIngestRequest({
          method: 'POST',
          path: '/internal/v1/logs/batch',
          timestamp,
          nonce,
          rawBody: raw,
          secret: SECRET
        })
      )
      .send(raw);
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ disposition: 'stored', storedCount: 1 });
    const [stored] = await q<{ message: string }>('SELECT message FROM log_events');
    expect(stored!.message).toBe('badbyte  token=[REDACTED] end');
    expect(await rows('logagent_cursors')).toBe(1);
  });

  it('a missing daily partition becomes 503 LOG_PARTITION_MISSING and nothing is committed', async () => {
    const rejection = await repository
      .acceptLogSegment({
        segment: segment([record()], 1),
        quota: defaultQuota,
        freeBytes: FREE,
        receivedAt: new Date('2031-01-01T00:00:00.000Z')
      })
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({ status: 503, code: 'LOG_PARTITION_MISSING' });
    expect(await rows('logagent_cursors')).toBe(0);
  });

  it('end to end through the ingest listener: signed request stores the redacted record, flag OFF answers 503', async () => {
    const accept2 = createLogBatchAcceptor({
      secret: async () => SECRET,
      nonceStore: new PostgresNonceStore(createPoolDatabase(pool as never)),
      sources: new Map([['nginx-access', { redaction: 'standard' as const }]]),
      quota: defaultQuota,
      repository,
      readFreeBytes: async () => FREE
    });
    const app = createIngestOnlyApi({
      ingest: {
        browser: { ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }),
          ingestBatch: async () => ({ status: 401, accepted: false as const, code: 'X' })
        },
        browserCorsOrigins: []
      },
      logsBatch: createLogBatchRouter({ accept: accept2 })
    });
    const send = (s: LogSegment, nonce: string) => {
      const raw = JSON.stringify(s);
      const timestamp = new Date().toISOString();
      return request(app)
        .post('/internal/v1/logs/batch')
        .set('content-type', 'application/json')
        .set('X-Ops-Key-Id', 'ops-log-writer-v1')
        .set('X-Ops-Timestamp', timestamp)
        .set('X-Ops-Nonce', nonce)
        .set(
          'X-Ops-Signature',
          signServerIngestRequest({
            method: 'POST',
            path: '/internal/v1/logs/batch',
            timestamp,
            nonce,
            rawBody: raw,
            secret: SECRET
          })
        )
        .send(raw);
    };
    const s = segment([record({ message: 'login password=hunter2 ok' })], 1);
    const response = await send(s, 'e2e-nonce-00000000001');
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ disposition: 'stored', storedCount: 1 });
    const [stored] = await q<{ message: string }>('SELECT message FROM log_events');
    expect(stored!.message).not.toContain('hunter2');
    expect((await send(s, 'e2e-nonce-00000000001')).status).toBe(401);

    await q(`UPDATE ops_feature_flags SET enabled = false WHERE key = 'log_ingest'`);
    const off = await send(segment([record()], 2), 'e2e-nonce-00000000002');
    expect(off.status).toBe(503);
    expect(off.headers['retry-after']).toBeDefined();
    expect(await rows('logagent_cursors')).toBe(1);
  });
});
