import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Client, Pool } from 'pg';
import { Secret, TOTP } from 'otpauth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { encryptTotpSecret, generateTotpSecret } from '../../../../../packages/security/src/mfa/totp.js';
import {
  createPlatformGrantService,
  PostgresPlatformGrantRepository,
  type PlatformGrantSubjectResolver
} from './platformGrantService.js';

const adminUrl = process.env.OPS_OM32_TEST_ADMIN_URL;
if (adminUrl) {
  const parsed = new URL(adminUrl);
  if (
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== '56471' ||
    parsed.username !== 'deploy' ||
    parsed.pathname !== '/postgres'
  ) {
    throw new Error('OPS_OM32_TEST_ADMIN_URL must target the isolated cluster maintenance connection');
  }
}

const databaseName = `orch_om32_ops_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const describePostgres = adminUrl ? describe : describe.skip;
const now = new Date('2026-12-12T02:00:15.000Z');
const encryptionKey = Buffer.alloc(32, 32);
const migrationDirectory = resolve('packages/db/migrations');

describePostgres.sequential('Platform grants on isolated PostgreSQL', () => {
  let admin: Client | undefined;
  let pool: Pool | undefined;
  let database: ReturnType<typeof createPoolDatabase>;
  let service: ReturnType<typeof createPlatformGrantService>;

  beforeAll(async () => {
    if (!adminUrl) throw new Error('OPS_OM32_TEST_ADMIN_URL is required');
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const databaseUrl = new URL(adminUrl);
    databaseUrl.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: databaseUrl.toString(), max: 4 });
    await pool.query(readFileSync(resolve(migrationDirectory, '0037_ops_platform_totp.sql'), 'utf8'));
    await pool.query(readFileSync(resolve(migrationDirectory, '0038_ops_platform_grants.sql'), 'utf8'));
    database = createPoolDatabase(pool);
    const repository = new PostgresPlatformGrantRepository(database);
    const resolveSubject: PlatformGrantSubjectResolver = async (_context, requested) => ({
      subject: {
        capability: requested.capability,
        targetKey: requested.targetKey,
        subjectDigest: 'a'.repeat(64)
      },
      targetLabel: 'Variables inventory'
    });
    service = createPlatformGrantService({
      repository,
      encryptionKey,
      rateLimitPepper: 'om32-test-rate-pepper',
      resolveSubject,
      now: () => now
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }
  });

  function context(authUid: string, sid: string) {
    return {
      principal: {
        kind: 'platform_staff' as const,
        authUid,
        sessionRef: `ops-sess-v1:${sid}`
      },
      sid,
      deadline: new Date(now.getTime() + 60 * 60 * 1000),
      maintenanceGeneration: 1n,
      requestId: randomUUID()
    };
  }

  function codeFor(secret: string, at: Date): string {
    return new TOTP({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30 })
      .generate({ timestamp: at.getTime() });
  }

  it('timestepCannotBeUsedAcrossSessions', async () => {
    const authUid = `om32-replay-${randomUUID()}`;
    const factorId = randomUUID();
    const secret = generateTotpSecret();
    await pool!.query(
      `INSERT INTO ops_platform_totp_factors
        (factor_id, auth_uid, generation, state, encrypted_secret, created_at, activated_at)
       VALUES ($1, $2, 1, 'active', $3, $4, $4)`,
      [factorId, authUid, encryptTotpSecret(secret, encryptionKey), now]
    );

    const requested = {
      capability: 'variables_reveal' as const,
      targetKey: 'inventory',
      // The service must use the broker resolver's digest, never this client value.
      subjectDigest: 'b'.repeat(64)
    };
    const firstContext = context(authUid, 'session-first');
    const secondContext = context(authUid, 'session-second');
    const firstChallenge = await service.issuePlatformGrant(
      firstContext,
      { phase: 'begin', subject: requested },
      { clientIp: '192.0.2.10' }
    );
    const secondChallenge = await service.issuePlatformGrant(
      secondContext,
      { phase: 'begin', subject: requested },
      { clientIp: '192.0.2.11' }
    );
    expect(firstChallenge).toMatchObject({
      subject: { capability: 'variables_reveal', targetKey: 'inventory', subjectDigest: 'a'.repeat(64) },
      targetLabel: 'Variables inventory'
    });
    expect(secondChallenge).toMatchObject({ challengeId: expect.any(String) });
    if (!('challengeId' in firstChallenge) || !('challengeId' in secondChallenge)) {
      throw new Error('begin must return a server-side challenge');
    }

    const code = codeFor(secret, now);
    const results = await Promise.allSettled([
      service.issuePlatformGrant(
        firstContext,
        { phase: 'verify', challengeId: firstChallenge.challengeId, code },
        { clientIp: '192.0.2.10' }
      ),
      service.issuePlatformGrant(
        secondContext,
        { phase: 'verify', challengeId: secondChallenge.challengeId, code },
        { clientIp: '192.0.2.11' }
      )
    ]);
    const completed = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(completed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'TOTP_REPLAYED' });
    expect((completed[0] as PromiseFulfilledResult<{ grantId?: string }>).value).toMatchObject({
      subject: { subjectDigest: 'a'.repeat(64) },
      reusable: true,
      grantId: expect.any(String)
    });

    const stored = await pool!.query<{ subject_digest: string }>(
      'SELECT subject_digest FROM ops_platform_grants WHERE auth_uid = $1',
      [authUid]
    );
    expect(stored.rows).toEqual([{ subject_digest: 'a'.repeat(64) }]);
    expect(
      await pool!.query('SELECT 1 FROM ops_totp_timestep_use WHERE factor_id = $1', [factorId])
    ).toMatchObject({ rowCount: 1 });

    const issuedResult = completed[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof service.issuePlatformGrant>>>;
    if (!('grantId' in issuedResult.value)) throw new Error('verify must issue a grant');
    const grant = issuedResult.value;
    await database!.transaction((transaction) =>
      service.authorizePlatformGrant({ ctx: firstContext, grantId: grant.grantId, subject: grant.subject, now, transaction })
    );
    await expect(
      database!.transaction((transaction) =>
        service.authorizePlatformGrant({
          ctx: firstContext,
          grantId: grant.grantId,
          subject: { ...grant.subject, subjectDigest: 'c'.repeat(64) },
          now,
          transaction
        })
      )
    ).rejects.toMatchObject({ code: 'GRANT_REQUIRED' });
  }, 30_000);

  it('consumes a one-time grant exactly once under concurrent admission transactions', async () => {
    const authUid = `om32-consume-${randomUUID()}`;
    const factorId = randomUUID();
    const secret = generateTotpSecret();
    await pool!.query(
      `INSERT INTO ops_platform_totp_factors
        (factor_id, auth_uid, generation, state, encrypted_secret, created_at, activated_at)
       VALUES ($1, $2, 1, 'active', $3, $4, $4)`,
      [factorId, authUid, encryptTotpSecret(secret, encryptionKey), now]
    );
    const ctx = context(authUid, 'session-one-time');
    const requested = {
      capability: 'variables_apply' as const,
      targetKey: 'app-one',
      subjectDigest: 'b'.repeat(64)
    };
    const challenge = await service.issuePlatformGrant(ctx, { phase: 'begin', subject: requested });
    if (!('challengeId' in challenge)) throw new Error('begin must return a challenge');
    const issued = await service.issuePlatformGrant(ctx, {
      phase: 'verify',
      challengeId: challenge.challengeId,
      code: codeFor(secret, now)
    });
    if (!('grantId' in issued)) throw new Error('verify must issue a grant');
    expect(issued).toMatchObject({ reusable: false, subject: { subjectDigest: 'a'.repeat(64) } });

    const consumed = await Promise.allSettled([
      database!.transaction((transaction) =>
        service.consumePlatformGrant({ ctx, grantId: issued.grantId, subject: issued.subject, now, transaction })
      ),
      database!.transaction((transaction) =>
        service.consumePlatformGrant({ ctx, grantId: issued.grantId, subject: issued.subject, now, transaction })
      )
    ]);
    expect(consumed.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = consumed.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
    expect(rejected?.reason).toMatchObject({ code: 'GRANT_REQUIRED' });
    expect(
      await pool!.query('SELECT consumed_at FROM ops_platform_grants WHERE grant_id = $1', [issued.grantId])
    ).toMatchObject({ rows: [{ consumed_at: now }] });
  }, 30_000);

  it('limits failed codes across sessions and persists the attempt before returning the error', async () => {
    const authUid = `om32-rate-${randomUUID()}`;
    const factorId = randomUUID();
    const secret = generateTotpSecret();
    await pool!.query(
      `INSERT INTO ops_platform_totp_factors
        (factor_id, auth_uid, generation, state, encrypted_secret, created_at, activated_at)
       VALUES ($1, $2, 1, 'active', $3, $4, $4)`,
      [factorId, authUid, encryptTotpSecret(secret, encryptionKey), now]
    );
    const subject = {
      capability: 'variables_reveal' as const,
      targetKey: 'inventory',
      subjectDigest: 'b'.repeat(64)
    };
    const validCode = codeFor(secret, now);
    const invalidCode = validCode === '000000' ? '000001' : '000000';

    for (let index = 0; index < 10; index += 1) {
      const ctx = context(authUid, `session-${index}`);
      const challenge = await service.issuePlatformGrant(
        ctx,
        { phase: 'begin', subject },
        { clientIp: `192.0.2.${index + 20}` }
      );
      if (!('challengeId' in challenge)) throw new Error('begin must return a challenge');
      await expect(
        service.issuePlatformGrant(
          ctx,
          { phase: 'verify', challengeId: challenge.challengeId, code: invalidCode },
          { clientIp: `192.0.2.${index + 20}` }
        )
      ).rejects.toMatchObject({ code: 'TOTP_INVALID' });
    }

    const buckets = await pool!.query<{ bucket_kind: string; attempt_count: number }>(
      'SELECT bucket_kind, attempt_count FROM ops_totp_rate_limits WHERE bucket_kind = $1 ORDER BY attempt_count DESC',
      ['factor']
    );
    expect(buckets.rows[0]?.attempt_count).toBe(10);
    const nextContext = context(authUid, 'new-session');
    const nextChallenge = await service.issuePlatformGrant(
      nextContext,
      { phase: 'begin', subject },
      { clientIp: '192.0.2.99' }
    );
    if (!('challengeId' in nextChallenge)) throw new Error('begin must return a challenge');
    await expect(
      service.issuePlatformGrant(
        nextContext,
        { phase: 'verify', challengeId: nextChallenge.challengeId, code: codeFor(secret, now) },
        { clientIp: '192.0.2.99' }
      )
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  }, 30_000);
});
