import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import {
  readOpsGeneration,
  type OpsGeneration,
  type OpsRuntimeDatabase,
  type OpsTransaction
} from '../../../../../packages/db/src/opsSchemaAdmission.js';
import type { TelemetryEnvelopeV1 } from '../../../../../packages/contracts/src/telemetry.js';
import { PostgresIssueRepository } from '../../../../processor/src/issues/postgresIssueRepository.js';
import { processEnvelope } from '../../../../processor/src/issues/processEnvelope.js';
import { PostgresProcessorQueue } from '../../../../processor/src/queue/postgresProcessorQueue.js';
import { PostgresIssueInbox } from './postgresIssueInbox.js';

// Real PostgreSQL, OM-16. Only the shared test cluster and a private orch_om16_* DB are accepted.
const adminUrl = process.env.OM16_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM16_TEST_DATABASE_NAME;
if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM16_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om16_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM16_TEST_DATABASE_NAME must match orch_om16_*');
  }
}
const OWNER_ROLE = 'orch_om16_owner';

describe.skipIf(!adminUrl)('OM-16 issue inbox (real PostgreSQL)', () => {
  let admin: Client;
  let client: Client;
  let inbox: PostgresIssueInbox;
  let runtimeDatabase: OpsRuntimeDatabase;
  let generation: OpsGeneration;
  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await client.query(sql, parameters)).rows as T[];
  const clientId = randomUUID();
  const releaseId = randomUUID();
  const SAME_TS = '2026-08-22 03:00:00.123456+00';

  async function issue(input: {
    id?: string;
    title?: string;
    source?: string;
    severity?: string;
    status?: string;
    lastSeen?: string;
    releaseId?: string | null;
  }) {
    const id = input.id ?? randomUUID();
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, status, first_seen_at, last_seen_at, last_release_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz, $8)`,
      [
        id,
        `fp-${id}`,
        input.title ?? 'generic title',
        input.source ?? 'api',
        input.severity ?? 'high',
        input.status ?? 'new',
        input.lastSeen ?? SAME_TS,
        input.releaseId ?? null
      ]
    );
    return id;
  }

  async function event(issueId: string, fields: { requestId?: string; route?: string }) {
    await q(
      `INSERT INTO error_events (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source, severity,
         request_id, route, safe_message)
       VALUES ($1, now(), now(), $2, $3, $4, 'api', 'high', $5, $6, 'boom')`,
      [
        randomUUID(),
        `EVT_${randomUUID()}`,
        issueId,
        clientId,
        fields.requestId ?? null,
        fields.route ?? null
      ]
    );
  }

  const ids = (page: { issues: Array<{ id: string }> }) => page.issues.map((i) => i.id);

  const queryDatabase: OpsRuntimeDatabase['query'] = async <T>(
    sql: string,
    parameters: readonly unknown[] = []
  ) => ({
    rows: (await client.query(sql, [...parameters] as never[])).rows as T[]
  });

  async function transact<T>(operation: (transaction: OpsTransaction) => Promise<T>): Promise<T> {
    await client.query('BEGIN');
    try {
      const result = await operation({ query: queryDatabase });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  function processorRepository(): PostgresIssueRepository {
    return new PostgresIssueRepository(runtimeDatabase, generation);
  }

  async function enqueueAndClaim(envelope: TelemetryEnvelopeV1, receivedAt: Date) {
    const envelopeId = randomUUID();
    const payloadHash = 'a'.repeat(64);
    await q(
      `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash)
       VALUES ($1, $2, $3, $4)`,
      [clientId, envelope.idempotencyKey, envelope.eventId, payloadHash]
    );
    await q(
      `INSERT INTO ingest_envelopes
        (id, received_at, ingest_client_id, idempotency_key, event_id, source, payload, payload_hash)
       VALUES ($1, $2, $3, $4, $5, 'api', $6::jsonb, $7)`,
      [
        envelopeId,
        receivedAt,
        clientId,
        envelope.idempotencyKey,
        envelope.eventId,
        JSON.stringify({ envelope }),
        payloadHash
      ]
    );
    await q(
      `INSERT INTO ingest_processing (envelope_id, envelope_received_at, received_at)
       VALUES ($1, $2, $2)`,
      [envelopeId, receivedAt]
    );
    const claim = await new PostgresProcessorQueue(runtimeDatabase, generation).claimNext(
      'om16-inbox-test',
      new Date(receivedAt.getTime() + 1_000)
    );
    if (!claim) throw new Error('OM16_TEST_ENVELOPE_NOT_CLAIMED');
    return claim;
  }

  function telemetryEnvelope(input: { eventId: string; safeMessage: string }): TelemetryEnvelopeV1 {
    return {
      schemaVersion: 1,
      eventId: input.eventId as `EVT_${string}`,
      idempotencyKey: `idem-${randomUUID()}`,
      capturedAt: new Date().toISOString(),
      source: 'api',
      level: 'error',
      error: {
        name: 'TypeError',
        code: 'OM26_SYMBOLICATION',
        safeMessage: input.safeMessage,
        stack: 'TypeError: failed\n    at handle (https://vps.thienuy.edu.vn/assets/app.js:1:10)'
      },
      context: {
        release: 'a'.repeat(40),
        service: 'edutrack-web',
        environment: 'production'
      }
    };
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER_ROLE]);
    if (role.rowCount === 0) await admin.query(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    client = new Client({ connectionString: url.toString() });
    await client.connect();
    await client.query(`SET ROLE ${OWNER_ROLE}`);
    expect(
      (
        await q<{ rolsuper: boolean }>('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')
      )[0]!.rolsuper
    ).toBe(false);
    await migrateOpsDatabase({ query: queryDatabase });
    runtimeDatabase = { query: queryDatabase, transaction: transact };
    generation = await readOpsGeneration(runtimeDatabase);
    await q(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name) VALUES ($1, 'om16-client', 'server', 'api')`,
      [clientId]
    );
    await q(
      `INSERT INTO releases (id, service_name, release_sha, build_id, deployed_at) VALUES ($1, 'api', $2, 'build-77', now())`,
      [releaseId, 'a'.repeat(40)]
    );
    inbox = new PostgresIssueInbox(
      runtimeDatabase,
      () => new Date('2026-09-11T00:00:00.000Z')
    );
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
    await admin?.end();
  });

  it('pages stably across equal last_seen_at (no gaps, no duplicates, microsecond-exact)', async () => {
    const created: string[] = [];
    for (let i = 0; i < 7; i += 1) created.push(await issue({ title: 'paging' }));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await inbox.list({
        limit: 3,
        ...(cursor ? { cursor } : {}),
        filter: { q: 'paging' }
      });
      seen.push(...ids(page));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect([...seen].sort()).toEqual([...created].sort());
    expect(seen).toEqual([...seen].sort().reverse()); // equal last_seen_at => id DESC tiebreak
  });

  it('orders newer last_seen_at first and the cursor continues past a timestamp boundary', async () => {
    const newer = await issue({ title: 'boundary', lastSeen: '2026-08-23 00:00:00.000001+00' });
    const older = await issue({ title: 'boundary', lastSeen: '2026-08-23 00:00:00.000000+00' });
    const first = await inbox.list({ limit: 1, filter: { q: 'boundary' } });
    expect(ids(first)).toEqual([newer]);
    const second = await inbox.list({
      limit: 1,
      cursor: first.nextCursor!,
      filter: { q: 'boundary' }
    });
    expect(ids(second)).toEqual([older]);
    expect(second.nextCursor).toBeNull();
  });

  it('filters combine with AND', async () => {
    const hit = await issue({
      title: 'combo',
      source: 'browser',
      severity: 'critical',
      status: 'regressed',
      lastSeen: '2026-09-10 00:00:00+00',
      releaseId
    });
    await issue({
      title: 'combo',
      source: 'api',
      severity: 'critical',
      status: 'regressed',
      lastSeen: '2026-09-10 00:00:00+00',
      releaseId
    });
    await issue({
      title: 'combo',
      source: 'browser',
      severity: 'low',
      status: 'regressed',
      lastSeen: '2026-09-10 00:00:00+00',
      releaseId
    });
    await issue({
      title: 'combo',
      source: 'browser',
      severity: 'critical',
      status: 'new',
      lastSeen: '2026-09-10 00:00:00+00',
      releaseId
    });
    await issue({
      title: 'combo',
      source: 'browser',
      severity: 'critical',
      status: 'regressed',
      lastSeen: '2026-08-30 00:00:00+00',
      releaseId
    });
    await issue({
      title: 'combo',
      source: 'browser',
      severity: 'critical',
      status: 'regressed',
      lastSeen: '2026-09-10 00:00:00+00'
    });
    const page = await inbox.list({
      limit: 50,
      filter: {
        from: new Date('2026-09-01T00:00:00Z'),
        to: new Date('2026-09-30T00:00:00Z'),
        source: ['browser'],
        severity: ['critical'],
        status: ['regressed', 'investigating'],
        release: 'a'.repeat(40),
        q: 'combo'
      }
    });
    expect(ids(page)).toEqual([hit]);
    expect(
      ids(await inbox.list({ limit: 50, filter: { release: 'build-77', q: 'combo' } })).length
    ).toBe(5);
    expect(
      ids(await inbox.list({ limit: 50, filter: { release: 'no-such', q: 'combo' } }))
    ).toEqual([]);
  });

  it('requestId and route match occurrences', async () => {
    const withReq = await issue({ title: 'occ-a' });
    const other = await issue({ title: 'occ-b' });
    await event(withReq, { requestId: 'req-om16-1', route: '/api/v1/students' });
    await event(other, { requestId: 'req-om16-2', route: '/api/v1/classes' });
    expect(ids(await inbox.list({ limit: 10, filter: { requestId: 'req-om16-1' } }))).toEqual([
      withReq
    ]);
    expect(ids(await inbox.list({ limit: 10, filter: { route: '/api/v1/classes' } }))).toEqual([
      other
    ]);
    expect(
      ids(
        await inbox.list({
          limit: 10,
          filter: { requestId: 'req-om16-1', route: '/api/v1/classes' }
        })
      )
    ).toEqual([]);
  });

  it('q escapes % and _ and backslash', async () => {
    const pct = await issue({ title: 'rate 50%_off \\ promo' });
    await issue({ title: 'rate 50XXoff Y promo' });
    expect(ids(await inbox.list({ limit: 10, filter: { q: '50%_off' } }))).toEqual([pct]);
    expect(ids(await inbox.list({ limit: 10, filter: { q: '\\ promo' } }))).toEqual([pct]);
    expect(
      (await inbox.list({ limit: 10, filter: { q: '%' } })).issues.every((i) =>
        i.title.includes('%')
      )
    ).toBe(true);
    expect(ids(await inbox.list({ limit: 10, filter: { q: 'RATE 50' } })).length).toBe(2); // case-insensitive
  });

  it('limit clamps 1..100', async () => {
    expect((await inbox.list({ limit: 0, filter: {} })).issues).toHaveLength(1);
    for (let i = 0; i < 101; i += 1)
      await issue({ title: 'bulk', lastSeen: '2026-10-01 00:00:00+00' });
    expect((await inbox.list({ limit: 1000, filter: { q: 'bulk' } })).issues).toHaveLength(100);
  });

  it('rejects a tampered cursor with a typed error instead of reaching SQL', async () => {
    await expect(
      inbox.list({ limit: 5, cursor: Buffer.from("x'|y").toString('base64url') })
    ).rejects.toMatchObject({
      code: 'INVALID_ISSUE_CURSOR'
    });
  });

  it('persists symbolicated frames and unavailable status through the production repository into issue detail', async () => {
    const repository = processorRepository();
    const receivedAt = new Date();
    const symbolicatedEnvelope = telemetryEnvelope({
      eventId: `EVT_${randomUUID()}`,
      safeMessage: 'symbolicated occurrence'
    });
    const symbolicatedClaim = await enqueueAndClaim(symbolicatedEnvelope, receivedAt);
    const symbolicated = await processEnvelope(
      {
        envelopeId: symbolicatedClaim.envelopeId,
        receivedAt: symbolicatedClaim.receivedAt,
        claimToken: symbolicatedClaim.claimToken,
        ingestClientId: symbolicatedClaim.ingestClientId,
        envelope: symbolicatedClaim.envelope
      },
      repository,
      {
        symbolicate: async () => ({
          status: 'symbolicated',
          stackFrames: ['handle (src/handler.ts:12:5)']
        })
      }
    );
    const symbolicatedDetail = await inbox.detail(symbolicated.issueId);
    expect(symbolicatedDetail?.events[0]).toMatchObject({
      frames: ['handle (src/handler.ts:12:5)'],
      symbolication: 'symbolicated'
    });

    const unavailableEnvelope = telemetryEnvelope({
      eventId: `EVT_${randomUUID()}`,
      safeMessage: 'map unavailable occurrence'
    });
    const unavailableClaim = await enqueueAndClaim(unavailableEnvelope, receivedAt);
    const unavailable = await processEnvelope(
      {
        envelopeId: unavailableClaim.envelopeId,
        receivedAt: unavailableClaim.receivedAt,
        claimToken: unavailableClaim.claimToken,
        ingestClientId: unavailableClaim.ingestClientId,
        envelope: unavailableClaim.envelope
      },
      repository,
      {
        symbolicate: async () => ({
          status: 'unavailable',
          stackFrames: ['handle (https://vps.thienuy.edu.vn/assets/app.js:1:10)']
        })
      }
    );
    const unavailableDetail = await inbox.detail(unavailable.issueId);
    expect(unavailableDetail?.events[0]).toMatchObject({
      frames: ['handle (https://vps.thienuy.edu.vn/assets/app.js:1:10)'],
      symbolication: 'unavailable'
    });
    expect(unavailableDetail?.events).toHaveLength(1);
  });

  it('uses the (last_seen_at DESC, id DESC) index for an unfiltered page (EXPLAIN evidence)', async () => {
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, status, first_seen_at, last_seen_at)
       SELECT gen_random_uuid(), 'fp-bulk-' || g, 'bulk row ' || g, 'api', 'low', 'new',
              now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval
         FROM generate_series(1, 20000) AS g`
    );
    await q('ANALYZE error_issues');
    const plan = await q<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT id, title, last_seen_at FROM error_issues
        WHERE (last_seen_at, id) < ($1::timestamptz, $2::uuid)
        ORDER BY last_seen_at DESC, id DESC LIMIT 51`,
      [new Date(Date.now() - 600_000).toISOString(), randomUUID()]
    );
    const text = plan.map((row) => row['QUERY PLAN']).join('\n');
    if (process.env.OM16_EVIDENCE_FILE) writeFileSync(process.env.OM16_EVIDENCE_FILE, `${text}\n`);
    expect(text).toMatch(/Index.*Scan.*error_issues_last_seen_id_idx/u);
    expect(text).not.toMatch(/Sort/u);
  });
});
