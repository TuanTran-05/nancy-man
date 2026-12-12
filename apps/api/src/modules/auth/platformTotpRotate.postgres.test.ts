import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { Secret, TOTP } from 'otpauth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { opsMigrationManifest } from '../../../../../packages/db/src/migrationManifest.js';
import { encryptTotpSecret, generateTotpSecret } from '../../../../../packages/security/src/mfa/totp.js';
import { createPlatformGrantService, PostgresPlatformGrantRepository } from './platformGrantService.js';
import { createPlatformTotpService, type PlatformStaffDirectory } from './platformTotpService.js';
import { PostgresPlatformTotpRepository } from './postgresPlatformTotpRepository.js';

const adminUrl = process.env.OPS_OM32B_TEST_ADMIN_URL;
if (adminUrl) {
  const parsed = new URL(adminUrl);
  if (parsed.hostname !== '127.0.0.1' || parsed.port !== '56471' || parsed.username !== 'deploy' || parsed.pathname !== '/postgres') {
    throw new Error('OPS_OM32B_TEST_ADMIN_URL must target the isolated cluster maintenance connection');
  }
}

const databaseName = `orch_om32b_rotate_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const describePostgres = adminUrl ? describe : describe.skip;
const now = new Date('2026-12-12T02:00:15.000Z');
const encryptionKey = Buffer.alloc(32, 36);
const migrationIds = [
  '0001_ops_foundation',
  '0002_error_operations',
  '0009_alert_delivery_outbox',
  '0035_ops_alert_sender',
  '0036_ops_privileged_outbox',
  '0037_ops_platform_totp',
  '0038_ops_platform_grants'
] as const;

describePostgres.sequential('Platform TOTP durable rotate requests on isolated PostgreSQL', () => {
  let admin: Client | undefined;
  let pool: Pool | undefined;
  let grantService: ReturnType<typeof createPlatformGrantService>;
  let totpService: ReturnType<typeof createPlatformTotpService>;

  const directory: PlatformStaffDirectory = {
    async verifyAdminByAuthUid() { return { active: true, isAdmin: true }; }
  };

  beforeAll(async () => {
    if (!adminUrl) throw new Error('OPS_OM32B_TEST_ADMIN_URL is required');
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const databaseUrl = new URL(adminUrl);
    databaseUrl.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: databaseUrl.toString(), max: 4 });
    for (const id of migrationIds) {
      const migration = opsMigrationManifest.find((entry) => entry.id === id);
      if (!migration) throw new Error(`OM32B_MIGRATION_MISSING:${id}`);
      await pool.query(migration.sql);
    }
    const database = createPoolDatabase(pool);
    grantService = createPlatformGrantService({
      repository: new PostgresPlatformGrantRepository(database),
      encryptionKey,
      rateLimitPepper: 'om32b-test-rate-pepper',
      resolveSubject: async (_context, subject) => ({ subject, targetLabel: 'TOTP rotation' }),
      now: () => now
    });
    totpService = createPlatformTotpService({
      repository: new PostgresPlatformTotpRepository(database),
      directory,
      encryptionKey
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }
  });

  function context(authUid: string) {
    const sid = `session-${randomUUID()}`;
    return {
      principal: { kind: 'platform_staff' as const, authUid, sessionRef: `ops-sess-v1:${sid}` },
      sid,
      deadline: new Date(now.getTime() + 60 * 60_000),
      maintenanceGeneration: 1n,
      requestId: randomUUID()
    };
  }

  function codeFor(secret: string, at: Date): string {
    return new TOTP({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30 })
      .generate({ timestamp: at.getTime() });
  }

  async function insertActiveFactor(authUid: string): Promise<{ factorId: string; secret: string }> {
    const factorId = randomUUID();
    const secret = generateTotpSecret();
    await pool!.query(
      `INSERT INTO ops_platform_totp_factors
        (factor_id, auth_uid, generation, state, encrypted_secret, created_at, activated_at)
       VALUES ($1, $2, 1, 'active', $3, $4, $4)`,
      [factorId, authUid, encryptTotpSecret(secret, encryptionKey), now]
    );
    return { factorId, secret };
  }

  it('persists a 10-minute request bound to the verified principal and active factor without secret material', async () => {
    const authUid = `om32b-${randomUUID()}`;
    const factor = await insertActiveFactor(authUid);
    const expiresAt = new Date(now.getTime() + 10 * 60_000);
    const ctx = context(authUid);

    await expect(grantService.requestRotate(ctx, codeFor(factor.secret, now), { clientIp: '192.0.2.32' }))
      .resolves.toEqual({ requested: true, expiresAt: expiresAt.toISOString() });
    await expect(grantService.status(ctx)).resolves.toEqual({ enrolled: true, generation: 1, rotatePending: true });

    const requests = await pool!.query<{
      request_id: string;
      auth_uid: string;
      factor_id: string;
      factor_generation: number;
      status: string;
      requested_at: Date;
      expires_at: Date;
      columns: string[];
    }>(
      `SELECT request_id, auth_uid, factor_id, factor_generation, status, requested_at, expires_at,
              ARRAY(SELECT column_name FROM information_schema.columns
                     WHERE table_name = 'ops_platform_totp_rotate_requests') AS columns
         FROM ops_platform_totp_rotate_requests`
    );
    expect(requests.rows).toHaveLength(1);
    expect(requests.rows[0]).toMatchObject({
      request_id: expect.any(String),
      auth_uid: authUid,
      factor_id: factor.factorId,
      factor_generation: 1,
      status: 'pending',
      requested_at: now,
      expires_at: expiresAt
    });
    expect(requests.rows[0]?.columns).not.toEqual(expect.arrayContaining(['encrypted_secret', 'secret', 'otpauth_uri']));
    await expect(pool!.query(
      `INSERT INTO ops_platform_totp_rotate_requests
        (request_id, auth_uid, factor_id, factor_generation, status, requested_at, expires_at)
       VALUES ($1, $2, $3, 1, 'pending', $4, $5)`,
      [randomUUID(), `${authUid}-other`, factor.factorId, now, expiresAt]
    )).rejects.toThrow();
  }, 30_000);

  it('does not rotate or revoke an active factor without a matching pending request', async () => {
    const authUid = `om32b-no-request-${randomUUID()}`;
    const factor = await insertActiveFactor(authUid);

    await expect(totpService.beginEnrollment({ authUid, mode: 'rotate', now }))
      .rejects.toMatchObject({ message: 'ROTATE_REQUEST_REQUIRED' });
    expect(await pool!.query(
      `SELECT state FROM ops_platform_totp_factors WHERE auth_uid = $1 ORDER BY generation`, [authUid]
    )).toMatchObject({ rows: [{ state: 'active' }] });
    expect(factor.factorId).toBeTruthy();
  }, 30_000);

  it('expires and prunes a request before refusing rotation', async () => {
    const authUid = `om32b-expired-${randomUUID()}`;
    const factor = await insertActiveFactor(authUid);
    await grantService.requestRotate(context(authUid), codeFor(factor.secret, now), { clientIp: '192.0.2.33' });

    await expect(totpService.beginEnrollment({
      authUid,
      mode: 'rotate',
      now: new Date(now.getTime() + 10 * 60_000 + 1)
    })).rejects.toMatchObject({ message: 'ROTATE_REQUEST_REQUIRED' });
    expect(await pool!.query(
      'SELECT status FROM ops_platform_totp_rotate_requests WHERE auth_uid = $1', [authUid]
    )).toMatchObject({ rows: [] });
    expect(await pool!.query(
      'SELECT state FROM ops_platform_totp_factors WHERE auth_uid = $1', [authUid]
    )).toMatchObject({ rows: [{ state: 'active' }] });
  }, 30_000);

  it('binds a request to the factor generation that verified it', async () => {
    const authUid = `om32b-generation-${randomUUID()}`;
    const firstFactor = await insertActiveFactor(authUid);
    await grantService.requestRotate(context(authUid), codeFor(firstFactor.secret, now), { clientIp: '192.0.2.34' });
    const nextFactorId = randomUUID();
    await pool!.query(
      `UPDATE ops_platform_totp_factors SET state = 'revoked', revoked_at = $2
        WHERE factor_id = $1`,
      [firstFactor.factorId, now]
    );
    await pool!.query(
      `INSERT INTO ops_platform_totp_factors
        (factor_id, auth_uid, generation, state, encrypted_secret, created_at, activated_at)
       VALUES ($1, $2, 2, 'active', $3, $4, $4)`,
      [nextFactorId, authUid, encryptTotpSecret(generateTotpSecret(), encryptionKey), now]
    );

    await expect(totpService.beginEnrollment({ authUid, mode: 'rotate', now: new Date(now.getTime() + 1_000) }))
      .rejects.toMatchObject({ message: 'ROTATE_REQUEST_REQUIRED' });
    expect(await pool!.query(
      'SELECT status, factor_generation FROM ops_platform_totp_rotate_requests WHERE auth_uid = $1', [authUid]
    )).toMatchObject({ rows: [{ status: 'pending', factor_generation: 1 }] });
    expect(await pool!.query(
      'SELECT factor_id, state FROM ops_platform_totp_factors WHERE auth_uid = $1 ORDER BY generation', [authUid]
    )).toMatchObject({ rows: [{ factor_id: firstFactor.factorId, state: 'revoked' }, { factor_id: nextFactorId, state: 'active' }] });
  }, 30_000);

  it('consumes one pending request exactly once under concurrent CLI starts', async () => {
    const authUid = `om32b-cas-${randomUUID()}`;
    const factor = await insertActiveFactor(authUid);
    await grantService.requestRotate(context(authUid), codeFor(factor.secret, now), { clientIp: '192.0.2.35' });

    const starts = await Promise.allSettled([
      totpService.beginEnrollment({ authUid, mode: 'rotate', now: new Date(now.getTime() + 1_000) }),
      totpService.beginEnrollment({ authUid, mode: 'rotate', now: new Date(now.getTime() + 1_000) })
    ]);
    expect(starts.filter((start) => start.status === 'fulfilled')).toHaveLength(1);
    expect(starts.filter((start) => start.status === 'rejected')).toHaveLength(1);
    expect(await pool!.query(
      'SELECT status, consumed_at FROM ops_platform_totp_rotate_requests WHERE auth_uid = $1', [authUid]
    )).toMatchObject({ rows: [{ status: 'consumed', consumed_at: new Date(now.getTime() + 1_000) }] });
    expect(await pool!.query(
      'SELECT state FROM ops_platform_totp_factors WHERE auth_uid = $1 ORDER BY generation', [authUid]
    )).toMatchObject({ rows: [{ state: 'revoked' }, { state: 'pending' }] });
  }, 30_000);
});
