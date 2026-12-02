import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import express from 'express';
import { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import { issueTelemetryContextToken } from '../../../../../packages/security/src/telemetry/contextToken.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { createMonitoringRouter } from '../monitoring/monitoringRoutes.js';
import { PostgresRealtimeBrowserMetricsRepository } from '../monitoring/postgresRealtimeBrowserMetricsRepository.js';
import { createRealtimeBrowserMetricsService } from '../monitoring/realtimeBrowserMetrics.js';
import { createBrowserIngestService } from './browserIngest.js';
import { createIngestRouter } from './ingestRoutes.js';
import { PostgresIngestStore } from './postgresIngestStore.js';

const integrationDatabaseUrl = process.env.R08_T9_TEST_DATABASE_URL;
const fixturePath = new URL('./fixtures/r08-t9-realtime-metrics-summary.json', import.meta.url);
// Captured from createRealtimeMetricsReporter at Platform SHA 75a2d7bc9e42de93594c06060597b391071e66cf.
const goldenPayload = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, unknown>;
const goldenBucketStart = String((goldenPayload.summary as Record<string, unknown>).bucketStart);
const fixedNow = new Date('2026-11-29T19:35:00.000Z');
const allowedOrigin = 'https://staff.example.test';
const projectKey = 'r08-t9-fake-public-project-key';
const contextKeyId = 'r08-t9-fake-context-key-id';
const contextSecret = 'r08-t9-fake-context-signing-secret';
const telemetryContextToken = issueTelemetryContextToken(
  {
    audience: 'edutrack-ops-ingest',
    channel: 'browser',
    userRef: 'fixture-user-reference',
    role: 'teacher',
    displayLabel: 'Fixture Teacher',
    sessionHash: 'fixture-session-hash',
    nonce: 'fixture-nonce'
  },
  { keyId: contextKeyId, key: contextSecret, now: fixedNow }
);

if (integrationDatabaseUrl) {
  const target = new URL(integrationDatabaseUrl);
  const databaseName = target.pathname.slice(1);
  if (
    (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') ||
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_codex_r08_t9_[a-z0-9_]+$/u.test(databaseName)
  ) {
    throw new Error('R08_T9_TEST_DATABASE_URL must target an owned R08-T9 database on port 56471');
  }
}

function cloneGoldenPayload(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(goldenPayload)) as Record<string, unknown>;
}

describe.skipIf(!integrationDatabaseUrl)(
  'R08-T9 Platform-to-Ops golden contract (real PostgreSQL)',
  () => {
    it('preflights, ingests the Platform reporter fixture, rejects field/token mutations, and reads the rollup', async () => {
      const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
      const ingestClientId = randomUUID();
      try {
        await migrateOpsDatabase({
          query: async <Result>(sql: string, parameters: readonly unknown[] = []) => {
            const result = await pool.query(sql, [...parameters] as never[]);
            return { rows: result.rows as Result[] };
          }
        });
        await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', [
          goldenBucketStart.slice(0, 10)
        ]);
        await pool.query(
          `INSERT INTO ingest_clients (
           id, client_name, client_kind, service_name, public_key_id, allowed_origins
         ) VALUES ($1, $2, 'browser', 'r08-t9-golden-contract', $3, $4::jsonb)`,
          [
            ingestClientId,
            `r08-t9-golden-${randomUUID()}`,
            projectKey,
            JSON.stringify([allowedOrigin])
          ]
        );

        const database = createPoolDatabase(pool);
        const postgresStore = new PostgresIngestStore(database);
        const browser = createBrowserIngestService({
          store: postgresStore,
          sessionPepper: 'r08-t9-fake-session-pepper',
          browserContextKeyring: { [contextKeyId]: contextSecret },
          rateLimiter: { allow: async () => true },
          now: () => fixedNow
        });
        const realtimeMetrics = createRealtimeBrowserMetricsService({
          repository: new PostgresRealtimeBrowserMetricsRepository(database),
          now: () => fixedNow
        });
        const app = express();
        app.use(
          '/api/v1/ingest',
          createIngestRouter({
            browser,
            server: {
              ingest: async () => ({
                status: 202,
                accepted: true,
                duplicate: false,
                eventId: 'EVT_0123456789ABCDEFGHJKMNPQRS'
              }),
              ingestBatch: async () => ({ status: 202, accepted: 0, rejected: 0, results: [] })
            },
            browserCorsOrigins: [allowedOrigin]
          })
        );
        app.use(
          '/api/v1',
          createMonitoringRouter({
            client: {} as never,
            realtimeMetrics,
            session: {
              authorize: async () => ({
                sessionId: 'fixture-ops-session',
                userId: 'fixture-ops-owner',
                role: 'ops_owner'
              })
            },
            allowedOrigin: 'https://ops.example.test'
          })
        );

        const preflight = await request(app)
          .options('/api/v1/ingest/browser')
          .set('Origin', allowedOrigin)
          .set('Access-Control-Request-Method', 'POST')
          .set(
            'Access-Control-Request-Headers',
            'content-type,x-ops-project-key,x-ops-telemetry-context'
          )
          .expect(204);
        const allowedHeaders = preflight.headers['access-control-allow-headers']
          .split(',')
          .map((header: string) => header.trim().toLowerCase());
        expect(allowedHeaders).toContain('x-ops-telemetry-context');

        const bodyText = JSON.stringify(goldenPayload);
        expect(bodyText).not.toContain('telemetryContextToken');
        expect(bodyText).not.toContain(telemetryContextToken);
        expect(bodyText).not.toContain(contextSecret);

        const postGolden = (payload: Record<string, unknown>) =>
          request(app)
            .post('/api/v1/ingest/browser')
            .set('Origin', allowedOrigin)
            .set('X-Ops-Project-Key', projectKey)
            .set('X-Ops-Telemetry-Context', telemetryContextToken)
            .set('Content-Type', 'application/json')
            .send(JSON.stringify(payload));

        const renamedField = cloneGoldenPayload();
        const renamedSummary = renamedField.summary as Record<string, unknown>;
        const renamedCounters = renamedSummary.counters as Record<string, unknown>;
        renamedCounters.v2StreamOpen = renamedCounters.v2StreamOpens;
        delete renamedCounters.v2StreamOpens;
        await postGolden(renamedField)
          .expect(400)
          .expect(({ body }) =>
            expect(body).toEqual({ accepted: false, code: 'INVALID_METRICS_SUMMARY' })
          );

        const tokenInBody = cloneGoldenPayload();
        (tokenInBody.context as Record<string, unknown>).telemetryContextToken =
          telemetryContextToken;
        await postGolden(tokenInBody)
          .expect(400)
          .expect(({ body }) =>
            expect(body).toEqual({ accepted: false, code: 'INVALID_METRICS_SUMMARY' })
          );

        const rejectedMutationWrites = await pool.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM realtime_metric_ingest_dedup WHERE ingest_client_id = $1',
          [ingestClientId]
        );
        expect(rejectedMutationWrites.rows[0]?.count).toBe('0');

        const accepted = await postGolden(goldenPayload).expect(202);
        expect(accepted.body).toMatchObject({
          accepted: true,
          duplicate: false,
          eventId: goldenPayload.eventId
        });
        expect(accepted.headers['access-control-allow-origin']).toBe(allowedOrigin);

        const replay = await postGolden(goldenPayload).expect(202);
        expect(replay.body).toMatchObject({ accepted: true, duplicate: true });

        const context = goldenPayload.context as Record<string, unknown>;
        const read = await request(app)
          .get(
            `/api/v1/monitoring/realtime-browser?range=1h&portal=staff&release=${String(context.release)}&roleBucket=teacher&authenticatedOnly=true&granularity=5m`
          )
          .expect(200);
        expect(read.body).toMatchObject({
          authenticatedReports: 1,
          unauthenticatedReports: 0,
          totals: {
            sampleReports: 1,
            counters: { v2StreamOpens: 1, duplicates: 1 }
          },
          breakdown: [{ releaseSha: context.release, roleBucket: 'teacher', sampleReports: 1 }]
        });

        const dedupRows = await pool.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM realtime_metric_ingest_dedup WHERE ingest_client_id = $1',
          [ingestClientId]
        );
        expect(dedupRows.rows[0]?.count).toBe('1');
      } finally {
        await pool.end();
      }
    }, 30_000);
  }
);
