import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { createBrowserIngestService } from './browserIngest.js';
import { PostgresBrowserRateLimiter } from './postgresBrowserRateLimiter.js';
import { PostgresIngestStore } from './postgresIngestStore.js';
import { createRealtimeMetricsSummary } from './realtimeMetricsSummary.testSupport.js';

// Disposable database on the local test cluster; needs the NOLOGIN role ops_retention_job.
const url = process.env.OPS_INGEST500_DATABASE_URL;

describe.skipIf(!url)('browser events that used to answer 500 (real PostgreSQL)', () => {
  const admin = new Pool({ connectionString: url, max: 2 });
  // The ingest runtime: real Ops migrations, then only what each statement needs. No UPDATE on the
  // append-only tables (0002/0033 revoke it from PUBLIC) nor on the metrics dedup table.
  const role = `ops_ingest_rt_${process.pid}`;
  const pool = new Pool({ connectionString: url, max: 10, options: `-c role=${role}` });
  beforeAll(async () => {
    await migrateOpsDatabase({
      query: async <T>(sql: string, p: readonly unknown[] = []) => ({ rows: (await admin.query(sql, [...p] as never[])).rows as T[] })
    });
    for (const sql of [
      `CREATE ROLE ${role} NOLOGIN`,
      `GRANT USAGE ON SCHEMA public TO ${role}`,
      `GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO ${role}`,
      `GRANT UPDATE ON ingest_rate_limits, realtime_browser_metric_buckets, ingest_provenance_minute, ingest_request_minute TO ${role}`
    ]) await admin.query(sql);
    await admin.query(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name, public_key_id, allowed_origins)
       VALUES ($1, 'poison', 'browser', 'edutrack-web', 'poison-key', '["https://x.test"]'::jsonb)`,
      [randomUUID()]
    );
  }, 120_000);
  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP OWNED BY ${role}`);
    await admin.query(`DROP ROLE ${role}`);
    await admin.end();
  });

  let n = 0;
  const make = (error: Record<string, unknown> = {}) => {
    const id = `EVT_${String(++n).padStart(26, '0')}`;
    return {
      schemaVersion: 1, eventId: id, idempotencyKey: id, capturedAt: new Date().toISOString(),
      source: 'browser', level: 'error',
      error: { name: 'Error', code: 'BROWSER_EXCEPTION', safeMessage: 'boom', ...error },
      context: { release: 'a'.repeat(40), service: 'edutrack-web', environment: 'production' }
    };
  };
  const send = (body: unknown) => {
    const database = createPoolDatabase(pool);
    return createBrowserIngestService({
      store: new PostgresIngestStore(database),
      sessionPepper: 'p',
      browserContextKeyring: {},
      rateLimiter: new PostgresBrowserRateLimiter({ database, pepper: 'p' })
    }).ingest({ origin: 'https://x.test', projectKey: 'poison-key', clientIp: '203.0.113.9', ingress: 'vps', rawBody: JSON.stringify(body) });
  };
  const metrics = () => {
    const bucket = new Date(Math.floor(Date.now() / 300_000) * 300_000).toISOString();
    const summary = createRealtimeMetricsSummary(bucket);
    summary.context.release = 'b'.repeat(40);
    summary.summary.counters.v2StreamOpens = 1;
    return summary;
  };

  it('answers 202 duplicate when the same event is sent again', async () => {
    const event = make();
    await expect(send(event)).resolves.toMatchObject({ status: 202, duplicate: false });
    await expect(send(event)).resolves.toMatchObject({ status: 202, duplicate: true });
  });

  it('answers 202 to two identical sends in parallel, one of them as duplicate', async () => {
    for (const event of [make(), make(), make()]) {
      const both = await Promise.all([send(event), send(event)]);
      expect(both.map((r) => r.status)).toEqual([202, 202]);
      expect(both.map((r) => 'duplicate' in r && r.duplicate).sort()).toEqual([false, true]);
    }
  });

  it('does the same for a metrics summary, resent and in parallel', async () => {
    const summary = metrics();
    const both = await Promise.all([send(summary), send(summary)]);
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    await expect(send(summary)).resolves.toMatchObject({ status: 202, duplicate: true });
  });

  it('answers 409 when the resent event changed', async () => {
    const event = make();
    await expect(send(event)).resolves.toMatchObject({ status: 202 });
    await expect(send({ ...event, level: 'warning' })).resolves.toMatchObject({ status: 409 });
  });

  it('accepts NUL and split surrogates', async () => {
    for (const event of [
      make({ safeMessage: 'a\u0000b' }), make({ stack: 'at x\u0000' }),
      make({ safeMessage: 'x\ud800y' }), make({ safeMessage: 'a'.repeat(1999) + '😀' })
    ]) {
      await expect(send(event)).resolves.toMatchObject({ status: 202, duplicate: false });
    }
  });
});
