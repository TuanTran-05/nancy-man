import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import { createPrivilegedOperationService } from '../modules/audit/privilegedOperationService.js';
import { createPoolDatabase } from './poolDatabase.js';
import { startOpsApi } from './main.js';

// Real PostgreSQL, OM-12b: boots the real runtime wiring (3 listeners on loopback). Only the shared test
// cluster and private orch_om12b_* DB/role are accepted; nothing else is contacted.
const adminUrl = process.env.OM12B_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM12B_TEST_DATABASE_NAME;
const ROLE = 'orch_om12b_app';

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM12B_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om12b_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM12B_TEST_DATABASE_NAME must match orch_om12b_*');
  }
}

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolve) => {
      const server = createServer();
      server.listen(0, '127.0.0.1', () => resolve(server));
    }))
  );
  const ports = servers.map((server) => (server.address() as { port: number }).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

async function status(port: number, path: string, method = 'GET'): Promise<number | 'refused'> {
  try {
    return (await fetch(`http://127.0.0.1:${port}${path}`, { method })).status;
  } catch {
    return 'refused';
  }
}

describe.skipIf(!adminUrl)('startOpsApi listeners (real PostgreSQL)', () => {
  let admin: Client;
  let testPool: Pool;
  let retentionRoleCreatedByTest = false;
  let secrets: string;
  let databaseUrl: string;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    const retentionRole = await admin.query<{ rolsuper: boolean; rolcanlogin: boolean }>(
      'SELECT rolsuper, rolcanlogin FROM pg_roles WHERE rolname = $1',
      ['ops_retention_job']
    );
    if (!retentionRole.rows[0]) {
      await admin.query('CREATE ROLE ops_retention_job NOLOGIN');
      retentionRoleCreatedByTest = true;
    } else {
      expect(retentionRole.rows[0]).toEqual({ rolsuper: false, rolcanlogin: false });
    }
    await admin.query(`CREATE ROLE ${ROLE} LOGIN NOSUPERUSER`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${ROLE}`);
    const url = new URL(adminUrl!);
    url.username = ROLE;
    url.pathname = `/${databaseName}`;
    databaseUrl = url.toString();
    const app = new Client({ connectionString: databaseUrl });
    await app.connect();
    try {
      expect((await app.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper).toBe(false);
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
          rows: (await app.query(sql, [...parameters] as never[])).rows as T[]
        })
      });
    } finally {
      await app.end();
    }
    testPool = new Pool({ connectionString: databaseUrl, max: 4 });
    secrets = await mkdtemp(join(tmpdir(), 'om12b-secrets-'));
    const files: Record<string, string> = {
      'ops-database-url': databaseUrl,
      'ops-session-pepper': 'p'.repeat(40),
      'ops-rate-limit-pepper': 'r'.repeat(40),
      'ops-auth-session-pepper': 'a'.repeat(40),
      'ops-mfa-encryption-key': Buffer.alloc(32, 7).toString('base64url'),
      'ops-password-fingerprint-pepper': 'f'.repeat(40),
      'ops-legacy-monitoring-hmac': 'l'.repeat(40),
      'browser-context-edutrack-v1': 'b'.repeat(40),
      'platform-verifier-database-url': databaseUrl,
      'platform-console-v1': 'c'.repeat(40)
    };
    for (const [name, value] of Object.entries(files)) {
      await writeFile(join(secrets, name), value, { mode: 0o600 });
      await chmod(join(secrets, name), 0o600);
    }
  }, 120_000);

  afterAll(async () => {
    await testPool?.end();
    if (secrets) await rm(secrets, { recursive: true, force: true });
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${ROLE}`);
    if (retentionRoleCreatedByTest) await admin?.query('DROP ROLE IF EXISTS ops_retention_job');
    await admin?.end();
  });

  function environment(ports: number[], extra: Record<string, string> = {}): Record<string, string> {
    return {
      OPS_API_HOST: '127.0.0.1',
      OPS_API_PORT: String(ports[0]),
      OPS_INGEST_PORT: String(ports[1]),
      OPS_BROKER_PORT: String(ports[2]),
      OPS_PUBLIC_URL: 'https://man.thienuy.edu.vn',
      OPS_SECRET_DIRECTORY: secrets,
      OPS_DATABASE_URL_REFERENCE: 'ops-database-url',
      OPS_SESSION_PEPPER_REFERENCE: 'ops-session-pepper',
      OPS_RATE_LIMIT_PEPPER_REFERENCE: 'ops-rate-limit-pepper',
      OPS_AUTH_SESSION_PEPPER_REFERENCE: 'ops-auth-session-pepper',
      OPS_MFA_ENCRYPTION_KEY_REFERENCE: 'ops-mfa-encryption-key',
      OPS_PASSWORD_FINGERPRINT_PEPPER_REFERENCE: 'ops-password-fingerprint-pepper',
      OPS_LEGACY_MONITORING_HMAC_REFERENCE: 'ops-legacy-monitoring-hmac',
      OPS_BROWSER_CONTEXT_KEY_ID: 'edutrack-browser-v1',
      OPS_BROWSER_CONTEXT_KEY_REFERENCE: 'browser-context-edutrack-v1',
      OPS_OBJECT_STORE_DIRECTORY: join(secrets, 'objects'),
      OPS_BROWSER_CORS_ORIGINS: 'https://thienuy.edu.vn',
      OPS_TELEMETRY_ENABLED: 'false',
      OPS_SQL_WORKER_ENABLED: 'false',
      OPS_VARIABLES_READ_ONLY_ENABLED: 'false',
      ...extra
    };
  }

  it('default (OPS_BROKER_ENABLED unset): legacy and ingest listen, broker port stays closed', async () => {
    const ports = await freePorts(3);
    const api = await startOpsApi(environment(ports));
    try {
      expect(await status(ports[0]!, '/healthz')).toBe(200);
      expect(await status(ports[1]!, '/healthz')).toBe(200);
      expect(await status(ports[2]!, '/broker/v1/issues')).toBe('refused');
      // ingest-only listener: no legacy routes; legacy listener: no broker routes
      expect(await status(ports[1]!, '/api/v1/issues')).toBe(404);
      expect(await status(ports[1]!, '/api/v1/auth/login', 'POST')).toBe(404);
      expect(await status(ports[1]!, '/api/v1/ingest/server', 'POST')).toBeGreaterThanOrEqual(400);
      expect(await status(ports[0]!, '/broker/v1/issues')).toBe(404);
    } finally {
      await api.close();
    }
    expect(await status(ports[0]!, '/healthz')).toBe('refused');
    expect(await status(ports[1]!, '/healthz')).toBe('refused');
  }, 60_000);

  it('OPS_BROKER_ENABLED=true opens 3103: no assertion => 401, no /api/v1 there; close frees all ports', async () => {
    const ports = await freePorts(3);
    const api = await startOpsApi(
      environment(ports, {
        OPS_BROKER_ENABLED: 'true',
        OPS_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: 'platform-verifier-database-url',
        OPS_PLATFORM_CONSOLE_SECRET_REFERENCE: 'platform-console-v1'
      })
    );
    try {
      expect(await status(ports[2]!, '/broker/v1/issues')).toBe(401);
      expect(await status(ports[2]!, '/broker/v1/issues', 'POST')).toBe(401);
      expect(await status(ports[2]!, '/api/v1/issues')).toBe(404);
      expect(await status(ports[2]!, '/healthz')).toBe(404);
      expect(await status(ports[0]!, '/healthz')).toBe(200);
      expect(await status(ports[1]!, '/healthz')).toBe(200);
    } finally {
      await api.close();
    }
    for (const port of ports) expect(await status(port, '/healthz')).toBe('refused');
  }, 60_000);

  it('reconciles a durable pending TOTP reset before opening listeners', async () => {
    const operationId = randomUUID();
    const now = new Date('2026-12-12T03:00:00.000Z');
    const operations = createPrivilegedOperationService({
      database: createPoolDatabase(testPool),
      now: () => now
    });
    await operations.admitPrivilegedOperation({
      operationId,
      actor: { kind: 'ops_user', userId: 'host-uid-test', sessionId: 'session-test' },
      action: 'totp_reset',
      safeTarget: 'admin:staff-test',
      subjectDigest: 'b'.repeat(64),
      requestId: `REQ_${operationId}`
    });
    const ports = await freePorts(3);
    const api = await startOpsApi(environment(ports));
    try {
      const row = await testPool.query<{ state: string }>(
        'SELECT state FROM ops_privileged_operations WHERE operation_id = $1',
        [operationId]
      );
      expect(row.rows).toEqual([{ state: 'unknown' }]);
      expect((await testPool.query(
        `SELECT phase FROM ops_privileged_audit_entries WHERE operation_id = $1
         ORDER BY audit_sequence`,
        [operationId]
      )).rows).toEqual([{ phase: 'admitted' }, { phase: 'unknown' }]);
    } finally {
      await api.close();
    }
  }, 60_000);

  it('a port collision fails startup and leaves nothing listening', async () => {
    const ports = await freePorts(3);
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(ports[1]!, '127.0.0.1', resolve));
    try {
      await expect(startOpsApi(environment(ports))).rejects.toThrow(/EADDRINUSE/u);
      expect(await status(ports[0]!, '/healthz')).toBe('refused');
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  }, 60_000);
});
