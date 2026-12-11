import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import type { OpsRuntimeDatabase } from '../../../../packages/db/src/opsSchemaAdmission.js';
import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { PostgresIssueInbox } from '../../../api/src/modules/issues/postgresIssueInbox.js';
import { runDailyErrorRetention } from './dailyErrorRetention.js';

// Real PostgreSQL is restricted to the isolated local fixture cluster.
//   OM27E_TEST_ADMIN_URL=postgres://deploy@127.0.0.1:56471/postgres
const adminUrl = process.env.OM27E_TEST_ADMIN_URL;
if (adminUrl) {
  const target = new URL(adminUrl);
  if (
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    target.password !== ''
  ) {
    throw new Error(
      'OM27E_TEST_ADMIN_URL must target 127.0.0.1:56471 as deploy without a password'
    );
  }
}

const databaseName = `orch_om27e_${randomUUID().replaceAll('-', '')}`;
const ownerRole = `orch_om27e_owner_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const retentionRole = 'ops_retention_job';
const retentionLoginRole = `orch_om27e_login_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const retentionPassword = randomUUID().replaceAll('-', '');
const now = new Date('2026-12-11T00:00:00.000Z');
const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000);
const clientId = randomUUID();
const issueId = randomUUID();
const tombstoneIssueId = randomUUID();
const envelopeId = randomUUID();
const adminUrlString = adminUrl;

describe.skipIf(!adminUrl)('OM-27e daily error retention (real PostgreSQL)', () => {
  let admin: Client | undefined;
  let owner: Client | undefined;
  let ownerPool: Pool | undefined;
  let retentionPool: Pool | undefined;
  let createdOwnerRole = false;
  let createdRetentionRole = false;
  let markerDirectory: string | undefined;
  let markerPath: string | undefined;
  let credentialDirectory: string | undefined;

  const database = (): OpsRuntimeDatabase => ({
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
      rows: (await ownerPool!.query(sql, [...parameters])).rows as T[]
    }),
    transaction: async <T>(operation: Parameters<OpsRuntimeDatabase['transaction']>[0]) => {
      const client = await ownerPool!.connect();
      try {
        await client.query(`SET ROLE ${ownerRole}`);
        await client.query('BEGIN');
        const result = await operation({
          query: async <R>(sql: string, parameters: readonly unknown[] = []) => ({
            rows: (await client.query(sql, [...parameters])).rows as R[]
          })
        });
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

  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await owner!.query(sql, parameters)).rows as T[];

  const createBackupMarker = () => {
    markerDirectory = mkdtempSync(join(tmpdir(), 'ops-retention-pg-marker-'));
    chmodSync(markerDirectory, 0o2710);
    markerPath = join(markerDirectory, 'last-success');
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        setId: 'verified-fixture-set',
        verified: true,
        completedAt: now.toISOString(),
        completedMtimeMs: now.getTime(),
        ownerUid: process.getuid?.() ?? 0,
        pg: { sha256: 'a'.repeat(64), mtimeMs: now.getTime() - 1_000 },
        sqlite: { sha256: 'b'.repeat(64), mtimeMs: now.getTime() - 2_000 }
      }),
      { mode: 0o440 }
    );
    chmodSync(markerPath, 0o440);
  };

  beforeAll(async () => {
    if (!adminUrlString) return;
    admin = new Client({ connectionString: adminUrlString });
    await admin.connect();
    const ownerRoleResult = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      ownerRole
    ]);
    if (ownerRoleResult.rowCount === 0) {
      await admin.query(`CREATE ROLE ${ownerRole} NOSUPERUSER NOLOGIN`);
      createdOwnerRole = true;
    }
    const retentionRoleResult = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      retentionRole
    ]);
    if (retentionRoleResult.rowCount === 0) {
      await admin.query(
        `CREATE ROLE ${retentionRole} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
      );
      createdRetentionRole = true;
    }
    const capability = await admin.query<{
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolreplication: boolean;
      rolbypassrls: boolean;
    }>(
      'SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1',
      [retentionRole]
    );
    expect(capability.rows[0]).toEqual({
      rolcanlogin: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false
    });
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${ownerRole}`);
    const databaseUrl = new URL(adminUrlString);
    databaseUrl.pathname = `/${databaseName}`;
    owner = new Client({ connectionString: databaseUrl.toString() });
    await owner.connect();
    await owner.query(`SET ROLE ${ownerRole}`);
    ownerPool = new Pool({ connectionString: databaseUrl.toString(), max: 4 });
    await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await owner!.query(sql, [...parameters])).rows as T[]
      })
    });
    await admin.query(
      `CREATE ROLE ${retentionLoginRole} LOGIN INHERIT PASSWORD '${retentionPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE ${retentionRole}`
    );
    credentialDirectory = mkdtempSync(join(tmpdir(), 'ops-retention-credential-'));
    const credentialUrl = new URL(databaseUrl.toString());
    credentialUrl.username = retentionLoginRole;
    credentialUrl.password = retentionPassword;
    writeFileSync(
      join(credentialDirectory, 'ops-retention-database-url'),
      credentialUrl.toString(),
      {
        mode: 0o600
      }
    );
    chmodSync(join(credentialDirectory, 'ops-retention-database-url'), 0o600);
    const serviceDatabaseUrl = await new FileSecretResolver(credentialDirectory).resolve(
      'ops-retention-database-url'
    );
    if (!serviceDatabaseUrl) throw new Error('OPS_RETENTION_CREDENTIAL_UNAVAILABLE');
    retentionPool = new Pool({ connectionString: serviceDatabaseUrl, max: 2 });
    const serviceRole = await retentionPool.query<{
      current_user: string;
      can_login: boolean;
      is_superuser: boolean;
      is_capability_member: boolean;
      can_execute_retention: boolean;
    }>(`
      SELECT current_user,
             role.rolcanlogin AS can_login,
             role.rolsuper AS is_superuser,
             pg_has_role(current_user, 'ops_retention_job', 'MEMBER') AS is_capability_member,
             has_function_privilege(current_user,
               'run_daily_error_retention(timestamptz,timestamptz,boolean)', 'EXECUTE') AS can_execute_retention
        FROM pg_roles AS role
       WHERE role.rolname = current_user
    `);
    expect(serviceRole.rows[0]).toEqual({
      current_user: retentionLoginRole,
      can_login: true,
      is_superuser: false,
      is_capability_member: true,
      can_execute_retention: true
    });

    await q(`SELECT ensure_ops_daily_partitions(DATE '2026-10-31', DATE '2026-12-10')`);
    await q(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
       VALUES ($1, 'om27e-retention-client', 'server', 'retention-fixture')`,
      [clientId]
    );
    await q(`UPDATE ops_schema_generation SET schema_version = 2 WHERE singleton = true`);
    await q(
      `INSERT INTO error_issues
         (id, fingerprint, title, error_code, exception_type, source, severity, status,
          first_seen_at, last_seen_at, occurrence_count, affected_user_count, metadata)
       VALUES ($1, 'fp-om27e-late', 'Old title', 'ERR_LATE', 'TypeError', 'api', 'high',
               'resolved', '2026-10-31T12:00:00Z', '2026-10-31T12:00:00Z', 2, 1, '{"private":"old"}'),
              ($2, 'fp-om27e-tombstone', 'Old closed title', 'ERR_OLD', 'TypeError', 'api', 'high',
               'ignored', '2026-10-31T12:00:00Z', '2026-10-31T12:00:00Z', 1, 0, '{"private":"old"}')`,
      [issueId, tombstoneIssueId]
    );
    await q(
      `INSERT INTO error_events_v2
         (id, occurred_at, received_at, first_indexed_at, event_id, issue_id, ingest_client_id,
          source, severity, error_code, exception_type, safe_message)
       VALUES ($1, '2026-10-31T12:00:00Z', '2026-10-31T12:00:01Z', '2026-10-31T12:00:01Z',
               'EVT_OLD_OM27E_0001', $2, $3, 'api', 'high', 'ERR_LATE', 'TypeError', 'Old event detail'),
              ($4, '2026-10-31T12:30:00Z', '2026-10-31T12:30:01Z', '2026-10-31T12:30:01Z',
               'EVT_OLD_OM27E_0002', $5, $3, 'api', 'high', 'ERR_OLD', 'TypeError', 'Old closed detail'),
              ($6, '2026-10-31T12:00:00Z', '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z',
               'EVT_LATE_OM27E_0003', $2, $3, 'api', 'high', 'ERR_LATE', 'TypeError', 'New replay detail')`,
      [randomUUID(), issueId, clientId, randomUUID(), tombstoneIssueId, randomUUID()]
    );
    await q(
      `INSERT INTO error_issue_activity (id, issue_id, activity_type, occurred_at, comment)
       VALUES ($1, $2, 'commented', '2026-10-31T13:00:00Z', 'Old private comment'),
              ($3, $2, 'commented', '2026-12-10T11:00:00Z', 'Recent comment')`,
      [randomUUID(), issueId, randomUUID()]
    );
    const idem = 'om27e-retention-key-00000001';
    await q(
      `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash)
       VALUES ($1, $2, 'EVT_ENVELOPE_OM27E', $3)`,
      [clientId, idem, 'c'.repeat(64)]
    );
    await q(
      `INSERT INTO ingest_envelopes_v2
         (id, received_at, first_indexed_at, ingest_client_id, idempotency_key, event_id, source,
          payload, payload_hash)
       VALUES ($1, '2026-11-10T10:00:00Z', '2026-11-10T10:00:00Z', $2, $3,
               'EVT_ENVELOPE_OM27E', 'api', '{"safe":true}', $4)`,
      [envelopeId, clientId, idem, 'c'.repeat(64)]
    );
    await q(
      `INSERT INTO ingest_processing_v2
         (envelope_id, envelope_first_indexed_at, received_at, state, attempt_count)
       VALUES ($1, '2026-11-10T10:00:00Z', '2026-11-10T10:00:00Z', 'pending', 0)`,
      [envelopeId]
    );
    createBackupMarker();
  }, 180_000);

  afterAll(async () => {
    await ownerPool?.end();
    await retentionPool?.end();
    await owner?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`).catch(() => undefined);
    await admin?.query(`DROP ROLE IF EXISTS ${retentionLoginRole}`).catch(() => undefined);
    if (createdOwnerRole)
      await admin?.query(`DROP ROLE IF EXISTS ${ownerRole}`).catch(() => undefined);
    if (createdRetentionRole)
      await admin?.query(`DROP ROLE IF EXISTS ${retentionRole}`).catch(() => undefined);
    await admin?.end();
    if (markerDirectory) rmSync(markerDirectory, { recursive: true, force: true });
    if (credentialDirectory) rmSync(credentialDirectory, { recursive: true, force: true });
  });

  it('filters deep-link detail to recent indexed events and lets a live claim fence partition purge', async () => {
    await expect(
      runDailyErrorRetention({
        mode: 'apply',
        now,
        quota: { lowWarningDays: 7 },
        database: createPoolDatabase(retentionPool!) as OpsRuntimeDatabase,
        backupMarkerPath: markerPath
      })
    ).resolves.toMatchObject({
      partitions: expect.arrayContaining([
        'error_events_v2_20261031',
        'ingest_envelopes_v2_20261110'
      ]),
      blockingClaims: 1,
      dryRun: true
    });

    const inbox = new PostgresIssueInbox(database(), () => now);
    await expect(inbox.detail(issueId)).resolves.toMatchObject({
      issue: { title: 'Expired issue', severity: 'low' },
      events: [{ eventId: 'EVT_LATE_OM27E_0003', safeMessage: 'New replay detail' }],
      activities: [{ comment: 'Recent comment' }]
    });
    const summaries = await inbox.list({ limit: 10 });
    expect(summaries.issues.find(({ id }) => id === issueId)).toMatchObject({
      title: 'Expired issue',
      severity: 'low'
    });
    await expect(inbox.list({ limit: 10, filter: { q: 'Old title' } })).resolves.toMatchObject({
      issues: []
    });
    expect(
      await q<{ exists: boolean }>(
        "SELECT to_regclass('public.error_events_v2_20261031') IS NOT NULL AS exists"
      )
    ).toEqual([{ exists: true }]);
    expect(
      await q<{ exists: boolean }>(
        "SELECT to_regclass('public.ingest_provenance_minute') IS NOT NULL AS exists"
      )
    ).toEqual([{ exists: false }]);
  });

  it('tombstones only closed old issues and drops exact-bound partitions after terminal claims retire', async () => {
    await q("UPDATE ops_feature_flags SET enabled = true WHERE key = 'retention_purge'");
    for (const table of ['ingest_provenance_minute', 'ingest_request_minute']) {
      await q(`CREATE TABLE ${table} (bucket timestamptz PRIMARY KEY, value text NOT NULL)`);
      await q(
        `INSERT INTO ${table} (bucket, value)
         SELECT $1::timestamptz - make_interval(mins => minute), 'old'
           FROM generate_series(1, 1002) AS series(minute)`,
        [cutoff]
      );
      await q(`INSERT INTO ${table} (bucket, value) VALUES ($1, 'at-cutoff')`, [cutoff]);
    }
    const dryRun = await runDailyErrorRetention({
      mode: 'dry-run',
      now,
      quota: { lowWarningDays: 1 },
      database: createPoolDatabase(retentionPool!) as OpsRuntimeDatabase,
      backupMarkerPath: markerPath
    });
    expect(dryRun).toMatchObject({
      provenanceMinuteCandidates: 1002,
      provenanceMinuteDeleted: 0,
      requestMinuteCandidates: 1002,
      requestMinuteDeleted: 0,
      dryRun: true
    });
    await q(
      `UPDATE ingest_processing_v2 SET state = 'processed', completed_at = $1
        WHERE envelope_id = $2`,
      [now, envelopeId]
    );
    const result = await runDailyErrorRetention({
      mode: 'apply',
      now,
      quota: { lowWarningDays: 1 },
      database: createPoolDatabase(retentionPool!) as OpsRuntimeDatabase,
      backupMarkerPath: markerPath
    });
    expect(result).toMatchObject({
      provenanceMinuteCandidates: 1002,
      provenanceMinuteDeleted: 1000,
      requestMinuteCandidates: 1002,
      requestMinuteDeleted: 1000,
      dryRun: false
    });
    const nextBatch = await runDailyErrorRetention({
      mode: 'apply',
      now,
      quota: { lowWarningDays: 1 },
      database: createPoolDatabase(retentionPool!) as OpsRuntimeDatabase,
      backupMarkerPath: markerPath
    });
    expect(nextBatch).toMatchObject({
      provenanceMinuteCandidates: 2,
      provenanceMinuteDeleted: 2,
      requestMinuteCandidates: 2,
      requestMinuteDeleted: 2,
      dryRun: false
    });
    for (const table of ['ingest_provenance_minute', 'ingest_request_minute']) {
      expect(await q<{ bucket: Date }>(`SELECT bucket FROM ${table} ORDER BY bucket`)).toEqual([
        { bucket: cutoff }
      ]);
    }

    expect(result).toMatchObject({
      partitions: expect.arrayContaining([
        'error_events_v2_20261031',
        'ingest_envelopes_v2_20261110'
      ]),
      blockingClaims: 0,
      closedIssuesTombstoned: 1,
      dryRun: false
    });
    expect(
      await q<{ exists: boolean }>(
        "SELECT to_regclass('public.error_events_v2_20261031') IS NOT NULL AS exists"
      )
    ).toEqual([{ exists: false }]);
    expect(
      await q<{ exists: boolean }>(
        "SELECT to_regclass('public.ingest_envelopes_v2_20261110') IS NOT NULL AS exists"
      )
    ).toEqual([{ exists: false }]);
    expect(
      await q<{ exists: boolean }>(
        "SELECT to_regclass('public.error_events_v2_20261111') IS NOT NULL AS exists"
      )
    ).toEqual([{ exists: true }]);
    expect(
      await q<{ exists: boolean }>(
        "SELECT to_regclass('public.ingest_envelopes_v2_20261111') IS NOT NULL AS exists"
      )
    ).toEqual([{ exists: true }]);
    expect(
      await q<{ title: string; fingerprint: string; metadata: Record<string, unknown> }>(
        'SELECT title, fingerprint, metadata FROM error_issues WHERE id = $1',
        [tombstoneIssueId]
      )
    ).toEqual([{ title: 'Expired issue', fingerprint: 'fp-om27e-tombstone', metadata: {} }]);
  });
});
