import { createHash, createHmac, randomUUID } from 'node:crypto';

import type {
  GrantCapability,
  GrantSubject,
  GrantView,
  StaffOpsContext
} from '../../../../../packages/contracts/src/platformOpsGrants.js';
import { matchTotpTimeStep } from '../../../../../packages/security/src/mfa/totp.js';
import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';
import type { BrokerPrincipal, SystemGate } from '../../broker/platformAuthorizer.js';

export type StepUpRequest =
  | { phase: 'begin'; subject: GrantSubject }
  | { phase: 'verify'; challengeId: string; code: string };

export type StepUpChallenge = {
  challengeId: string;
  expiresAt: string;
  subject: GrantSubject;
  targetLabel: string;
};

export type PlatformTotpStatus = {
  enrolled: boolean;
  generation: number | null;
  rotatePending: boolean;
};

export type PlatformGrantErrorCode =
  | 'INVALID_REQUEST'
  | 'SESSION_EXPIRED'
  | 'TOTP_NOT_ENROLLED'
  | 'TOTP_INVALID'
  | 'TOTP_REPLAYED'
  | 'RATE_LIMITED'
  | 'CHALLENGE_REQUIRED'
  | 'CHALLENGE_EXPIRED'
  | 'FACTOR_CHANGED'
  | 'SUBJECT_UNAVAILABLE'
  | 'GRANT_REQUIRED'
  | 'GRANT_EXPIRED'
  | 'GRANT_NOT_REUSABLE'
  | 'GRANT_NOT_ONE_TIME';

export class PlatformGrantError extends Error {
  constructor(readonly code: PlatformGrantErrorCode) {
    super(code);
    this.name = 'PlatformGrantError';
  }
}

export type PlatformGrantSubjectResolver = (
  context: StaffOpsContext,
  requested: GrantSubject
) => Promise<{ subject: GrantSubject; targetLabel: string }>;

type ActiveFactor = { factorId: string; generation: number; encryptedSecret: string };
type RateLimitBucket = {
  bucketDigest: string;
  bucketKind: 'factor' | 'session' | 'ip';
  maximum: number;
};
type GrantWriteResult = 'issued' | 'rate_limited' | 'replayed' | 'factor_changed';
type RotateRequestWriteResult = 'requested' | 'rate_limited' | 'replayed' | 'factor_changed';

type GrantDatabase = Pick<TransactionalQueryDatabase, 'query' | 'transaction'>;
type GrantTransaction = Parameters<Parameters<TransactionalQueryDatabase['transaction']>[0]>[0];

export type PlatformGrantRepository = {
  findActiveFactor(authUid: string): Promise<ActiveFactor | null>;
  readStatus(authUid: string, now: Date): Promise<PlatformTotpStatus>;
  recordInvalidAttempt(input: { buckets: readonly RateLimitBucket[]; now: Date }): Promise<boolean>;
  issueGrant(input: {
    grantId: string;
    authUid: string;
    sid: string;
    factorId: string;
    factorGeneration: number;
    subject: GrantSubject;
    reusable: boolean;
    expiresAt: Date;
    timeStep: number;
    buckets: readonly RateLimitBucket[];
    now: Date;
  }): Promise<GrantWriteResult>;
  createRotateRequest(input: {
    requestId: string;
    authUid: string;
    factorId: string;
    factorGeneration: number;
    timeStep: number;
    buckets: readonly RateLimitBucket[];
    requestedAt: Date;
    expiresAt: Date;
  }): Promise<RotateRequestWriteResult>;
};

const grantPolicies: Readonly<Record<GrantCapability, { lifetimeMs: number; reusable: boolean }>> = {
  variables_reveal: { lifetimeMs: 10 * 60_000, reusable: true },
  variables_apply: { lifetimeMs: 5 * 60_000, reusable: false },
  database_pii: { lifetimeMs: 10 * 60_000, reusable: true },
  sql_read_preview: { lifetimeMs: 30 * 60_000, reusable: true },
  sql_write: { lifetimeMs: 5 * 60_000, reusable: false }
};

const CHALLENGE_TTL_MS = 2 * 60_000;
const ROTATE_REQUEST_TTL_MS = 10 * 60_000;
const MAX_CHALLENGES = 10_000;
const MAX_CHALLENGES_PER_ADMIN = 8;
const AUTH_UID_RE = /^[A-Za-z0-9:_-]{1,256}$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DIGEST_RE = /^[0-9a-f]{64}$/u;

function positiveInteger(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function dateValue(value: unknown): Date | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

function assertContext(context: StaffOpsContext, now: Date): void {
  if (
    !AUTH_UID_RE.test(context.principal.authUid) ||
    !context.sid ||
    !context.principal.sessionRef ||
    !Number.isFinite(context.deadline.getTime()) ||
    !Number.isFinite(now.getTime()) ||
    context.deadline.getTime() <= now.getTime()
  ) {
    throw new PlatformGrantError('SESSION_EXPIRED');
  }
}

function validateSubject(subject: GrantSubject): void {
  if (
    !subject ||
    !(subject.capability in grantPolicies) ||
    typeof subject.targetKey !== 'string' ||
    subject.targetKey.length < 1 ||
    subject.targetKey.length > 256 ||
    !DIGEST_RE.test(subject.subjectDigest)
  ) {
    throw new PlatformGrantError('INVALID_REQUEST');
  }
}

function targetLabel(value: string): string {
  let sanitized = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    sanitized += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : character;
  }
  const normalized = sanitized.replace(/\s+/gu, ' ').trim();
  return normalized.slice(0, 120) || 'Protected operation';
}

function retryDelay(attemptCount: number, maximum: number): number {
  const exponent = Math.min(6, Math.max(0, attemptCount - maximum - 1));
  return Math.min(15 * 60_000, 30_000 * 2 ** exponent);
}

/** Ops-side repository for grant issuance and the shared factor/session/IP replay limits. */
export class PostgresPlatformGrantRepository implements PlatformGrantRepository {
  constructor(private readonly database: GrantDatabase) {}

  async findActiveFactor(authUid: string): Promise<ActiveFactor | null> {
    const { rows } = await this.database.query<{
      factorId: string;
      generation: number | string;
      encryptedSecret: string;
    }>(
      `SELECT factor_id::text AS "factorId", generation, encrypted_secret AS "encryptedSecret"
         FROM ops_platform_totp_factors
        WHERE auth_uid = $1 AND state = 'active'
        ORDER BY generation DESC LIMIT 1`,
      [authUid]
    );
    const row = rows[0];
    if (!row) return null;
    const generation = positiveInteger(row.generation);
    if (!generation || !UUID_RE.test(row.factorId) || typeof row.encryptedSecret !== 'string') {
      throw new Error('PLATFORM_TOTP_FACTOR_INVALID');
    }
    return { factorId: row.factorId, generation, encryptedSecret: row.encryptedSecret };
  }

  async readStatus(authUid: string, now: Date): Promise<PlatformTotpStatus> {
    const { rows } = await this.database.query<{
      enrolled: boolean;
      generation: number | string | null;
      rotatePending: boolean;
    }>(
      `SELECT EXISTS (
                SELECT 1 FROM ops_platform_totp_factors
                 WHERE auth_uid = $1 AND state = 'active'
              ) AS enrolled,
              (SELECT max(generation) FROM ops_platform_totp_factors WHERE auth_uid = $1) AS generation,
              EXISTS (
                SELECT 1 FROM ops_platform_totp_rotate_requests r
                JOIN ops_platform_totp_factors f
                  ON f.factor_id = r.factor_id AND f.generation = r.factor_generation
                 WHERE r.auth_uid = $1 AND r.status = 'pending' AND r.expires_at > $2
                   AND f.auth_uid = r.auth_uid AND f.state = 'active'
              ) AS "rotatePending"`,
      [authUid, now]
    );
    const row = rows[0];
    if (!row || typeof row.enrolled !== 'boolean' || typeof row.rotatePending !== 'boolean') {
      throw new Error('PLATFORM_TOTP_STATUS_INVALID');
    }
    const generation = row.generation === null ? null : positiveInteger(row.generation);
    if (row.generation !== null && generation === null) throw new Error('PLATFORM_TOTP_STATUS_INVALID');
    return { enrolled: row.enrolled, generation, rotatePending: row.rotatePending };
  }

  async recordInvalidAttempt(input: { buckets: readonly RateLimitBucket[]; now: Date }): Promise<boolean> {
    return this.database.transaction((transaction) => consumeRateLimitBuckets(transaction, input.buckets, input.now));
  }

  async issueGrant(input: {
    grantId: string;
    authUid: string;
    sid: string;
    factorId: string;
    factorGeneration: number;
    subject: GrantSubject;
    reusable: boolean;
    expiresAt: Date;
    timeStep: number;
    buckets: readonly RateLimitBucket[];
    now: Date;
  }): Promise<GrantWriteResult> {
    return this.database.transaction(async (transaction) => {
      if (!(await consumeRateLimitBuckets(transaction, input.buckets, input.now))) return 'rate_limited';
      const active = await transaction.query<{ factor_id: string }>(
        `SELECT factor_id FROM ops_platform_totp_factors
          WHERE factor_id = $1 AND auth_uid = $2 AND generation = $3 AND state = 'active'
          FOR UPDATE`,
        [input.factorId, input.authUid, input.factorGeneration]
      );
      if (!active.rows.length) return 'factor_changed';
      const replay = await transaction.query<{ factor_id: string }>(
        `INSERT INTO ops_totp_timestep_use (factor_id, factor_generation, time_step, used_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING factor_id`,
        [input.factorId, input.factorGeneration, input.timeStep, input.now]
      );
      if (!replay.rows.length) return 'replayed';
      await transaction.query(
        `INSERT INTO ops_platform_grants
          (grant_id, auth_uid, session_id, factor_id, factor_generation, capability, target_key,
           subject_digest, reusable, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          input.grantId,
          input.authUid,
          input.sid,
          input.factorId,
          input.factorGeneration,
          input.subject.capability,
          input.subject.targetKey,
          input.subject.subjectDigest,
          input.reusable,
          input.now,
          input.expiresAt
        ]
      );
      return 'issued';
    });
  }

  async createRotateRequest(input: {
    requestId: string;
    authUid: string;
    factorId: string;
    factorGeneration: number;
    timeStep: number;
    buckets: readonly RateLimitBucket[];
    requestedAt: Date;
    expiresAt: Date;
  }): Promise<RotateRequestWriteResult> {
    return this.database.transaction(async (transaction) => {
      if (!(await consumeRateLimitBuckets(transaction, input.buckets, input.requestedAt))) return 'rate_limited';
      const active = await transaction.query<{ factor_id: string }>(
        `SELECT factor_id FROM ops_platform_totp_factors
          WHERE factor_id = $1 AND auth_uid = $2 AND generation = $3 AND state = 'active'
          FOR UPDATE`,
        [input.factorId, input.authUid, input.factorGeneration]
      );
      if (!active.rows.length) return 'factor_changed';
      const replay = await transaction.query<{ factor_id: string }>(
        `INSERT INTO ops_totp_timestep_use (factor_id, factor_generation, time_step, used_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING factor_id`,
        [input.factorId, input.factorGeneration, input.timeStep, input.requestedAt]
      );
      if (!replay.rows.length) return 'replayed';
      await transaction.query(
        `UPDATE ops_platform_totp_rotate_requests
            SET status = 'expired'
          WHERE status = 'pending' AND expires_at <= $1`,
        [input.requestedAt]
      );
      await transaction.query(
        `DELETE FROM ops_platform_totp_rotate_requests
          WHERE status = 'expired'`
      );
      await transaction.query(
        `UPDATE ops_platform_totp_rotate_requests
            SET status = 'expired'
          WHERE auth_uid = $1 AND status = 'pending'`,
        [input.authUid]
      );
      await transaction.query(
        `DELETE FROM ops_platform_totp_rotate_requests
          WHERE auth_uid = $1 AND status = 'expired'`,
        [input.authUid]
      );
      await transaction.query(
        `INSERT INTO ops_platform_totp_rotate_requests
          (request_id, auth_uid, factor_id, factor_generation, status, requested_at, expires_at)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6)`,
        [input.requestId, input.authUid, input.factorId, input.factorGeneration, input.requestedAt, input.expiresAt]
      );
      return 'requested';
    });
  }
}

async function consumeRateLimitBuckets(
  transaction: GrantTransaction,
  buckets: readonly RateLimitBucket[],
  now: Date
): Promise<boolean> {
  let allowed = true;
  const ordered = [...buckets].sort((left, right) => left.bucketDigest.localeCompare(right.bucketDigest));
  for (const bucket of ordered) {
    const { rows } = await transaction.query<{
      attemptCount: number | string;
      blockedUntil: Date | string | null;
    }>(
      `INSERT INTO ops_totp_rate_limits
        (bucket_digest, bucket_kind, window_started_at, attempt_count, blocked_until, updated_at)
       VALUES ($1, $2, $3, 1, NULL, $3)
       ON CONFLICT (bucket_digest) DO UPDATE SET
         window_started_at = CASE
           WHEN ops_totp_rate_limits.blocked_until > $3 THEN ops_totp_rate_limits.window_started_at
           WHEN ops_totp_rate_limits.window_started_at <= $3 - interval '15 minutes' THEN $3
           ELSE ops_totp_rate_limits.window_started_at END,
         attempt_count = CASE
           WHEN ops_totp_rate_limits.blocked_until > $3 THEN ops_totp_rate_limits.attempt_count
           WHEN ops_totp_rate_limits.window_started_at <= $3 - interval '15 minutes' THEN 1
           ELSE ops_totp_rate_limits.attempt_count + 1 END,
         blocked_until = CASE
           WHEN ops_totp_rate_limits.blocked_until > $3 THEN ops_totp_rate_limits.blocked_until
           WHEN ops_totp_rate_limits.window_started_at <= $3 - interval '15 minutes' THEN NULL
           ELSE ops_totp_rate_limits.blocked_until END,
         updated_at = CASE
           WHEN ops_totp_rate_limits.blocked_until > $3 THEN ops_totp_rate_limits.updated_at
           ELSE $3 END
       RETURNING attempt_count AS "attemptCount", blocked_until AS "blockedUntil"`,
      [bucket.bucketDigest, bucket.bucketKind, now]
    );
    const row = rows[0];
    if (!row) {
      allowed = false;
      continue;
    }
    const attemptCount = positiveInteger(row.attemptCount) ?? 1;
    const blockedUntil = row.blockedUntil === null ? null : dateValue(row.blockedUntil);
    if (blockedUntil && blockedUntil.getTime() > now.getTime()) {
      allowed = false;
      continue;
    }
    if (attemptCount > bucket.maximum) {
      const nextBlock = new Date(now.getTime() + retryDelay(attemptCount, bucket.maximum));
      await transaction.query(
        `UPDATE ops_totp_rate_limits SET blocked_until = $2, updated_at = $3 WHERE bucket_digest = $1`,
        [bucket.bucketDigest, nextBlock, now]
      );
      allowed = false;
    }
  }
  return allowed;
}

type PendingChallenge = {
  authUid: string;
  sid: string;
  sessionRef: string;
  maintenanceGeneration: string;
  factorId: string;
  factorGeneration: number;
  subject: GrantSubject;
  targetLabel: string;
  expiresAt: Date;
};

export type PlatformGrantService = {
  issuePlatformGrant(
    context: StaffOpsContext,
    request: StepUpRequest,
    requestInfo?: { clientIp: string }
  ): Promise<GrantView | StepUpChallenge>;
  status(context: StaffOpsContext): Promise<PlatformTotpStatus>;
  requestRotate(
    context: StaffOpsContext,
    code: string,
    requestInfo?: { clientIp: string }
  ): Promise<{ requested: true; expiresAt: string }>;
  authorizePlatformGrant(input: {
    ctx: StaffOpsContext;
    grantId: string;
    subject: GrantSubject;
    now: Date;
    transaction: GrantTransaction;
  }): Promise<{ factorGeneration: number; expiresAt: Date }>;
  consumePlatformGrant(input: {
    ctx: StaffOpsContext;
    grantId: string;
    subject: GrantSubject;
    now: Date;
    transaction: GrantTransaction;
  }): Promise<{ factorGeneration: number; expiresAt: Date }>;
};

export function createPlatformGrantService(input: {
  repository: PlatformGrantRepository;
  encryptionKey: Buffer;
  rateLimitPepper: string;
  resolveSubject: PlatformGrantSubjectResolver;
  now?: () => Date;
  issueId?: () => string;
}): PlatformGrantService {
  if (input.encryptionKey.length !== 32) throw new Error('TOTP encryption key must contain exactly 32 bytes');
  if (input.rateLimitPepper.length < 16) throw new Error('Rate limit pepper is too short');
  const now = input.now ?? (() => new Date());
  const issueId = input.issueId ?? randomUUID;
  const challenges = new Map<string, PendingChallenge>();

  function rateBuckets(context: StaffOpsContext, clientIp: string): RateLimitBucket[] {
    const digest = (kind: RateLimitBucket['bucketKind'], value: string) =>
      createHmac('sha256', input.rateLimitPepper).update(`${kind}\n${value}`, 'utf8').digest('hex');
    return [
      { bucketDigest: digest('factor', context.principal.authUid), bucketKind: 'factor', maximum: 10 },
      { bucketDigest: digest('session', context.sid), bucketKind: 'session', maximum: 5 },
      { bucketDigest: digest('ip', clientIp || 'unknown'), bucketKind: 'ip', maximum: 20 }
    ];
  }

  function cleanExpiredChallenges(at: Date): void {
    for (const [id, challenge] of challenges) {
      if (challenge.expiresAt.getTime() <= at.getTime()) challenges.delete(id);
    }
  }

  async function resolveRequestedSubject(
    context: StaffOpsContext,
    requested: GrantSubject
  ): Promise<{ subject: GrantSubject; targetLabel: string }> {
    validateSubject(requested);
    let resolved: { subject: GrantSubject; targetLabel: string };
    try {
      resolved = await input.resolveSubject(context, requested);
    } catch {
      throw new PlatformGrantError('SUBJECT_UNAVAILABLE');
    }
    validateSubject(resolved.subject);
    if (
      resolved.subject.capability !== requested.capability ||
      resolved.subject.targetKey !== requested.targetKey ||
      typeof resolved.targetLabel !== 'string'
    ) {
      throw new PlatformGrantError('SUBJECT_UNAVAILABLE');
    }
    return { subject: resolved.subject, targetLabel: targetLabel(resolved.targetLabel) };
  }

  async function verifyCode(
    context: StaffOpsContext,
    code: string,
    clientIp: string
  ): Promise<{ factor: ActiveFactor; timeStep: number; buckets: RateLimitBucket[] }> {
    assertContext(context, now());
    if (!/^\d{6}$/u.test(code)) throw new PlatformGrantError('TOTP_INVALID');
    const factor = await input.repository.findActiveFactor(context.principal.authUid);
    if (!factor) throw new PlatformGrantError('TOTP_NOT_ENROLLED');
    const at = now();
    const timeStep = matchTotpTimeStep({
      encryptedSecret: factor.encryptedSecret,
      encryptionKey: input.encryptionKey,
      token: code,
      now: at
    });
    const buckets = rateBuckets(context, clientIp);
    if (timeStep === null) {
      const allowed = await input.repository.recordInvalidAttempt({ buckets, now: at });
      throw new PlatformGrantError(allowed ? 'TOTP_INVALID' : 'RATE_LIMITED');
    }
    return { factor, timeStep, buckets };
  }

  function assertChallengeBinding(context: StaffOpsContext, challenge: PendingChallenge, at: Date): void {
    assertContext(context, at);
    if (
      challenge.authUid !== context.principal.authUid ||
      challenge.sid !== context.sid ||
      challenge.sessionRef !== context.principal.sessionRef ||
      challenge.maintenanceGeneration !== context.maintenanceGeneration.toString()
    ) {
      throw new PlatformGrantError('CHALLENGE_REQUIRED');
    }
    if (challenge.expiresAt.getTime() <= at.getTime()) throw new PlatformGrantError('CHALLENGE_EXPIRED');
  }

  return {
    async status(context) {
      const at = now();
      assertContext(context, at);
      return input.repository.readStatus(context.principal.authUid, at);
    },

    async issuePlatformGrant(context, request, requestInfo = { clientIp: 'unknown' }) {
      const at = now();
      assertContext(context, at);
      cleanExpiredChallenges(at);
      if (request.phase === 'begin') {
        const [factor, resolved] = await Promise.all([
          input.repository.findActiveFactor(context.principal.authUid),
          resolveRequestedSubject(context, request.subject)
        ]);
        if (!factor) throw new PlatformGrantError('TOTP_NOT_ENROLLED');
        const expiresAt = new Date(Math.min(at.getTime() + CHALLENGE_TTL_MS, context.deadline.getTime()));
        if (expiresAt.getTime() <= at.getTime()) throw new PlatformGrantError('SESSION_EXPIRED');
        for (const [id, value] of challenges) {
          if (value.authUid === context.principal.authUid && value.sid === context.sid) challenges.delete(id);
        }
        while (challenges.size >= MAX_CHALLENGES) {
          const oldest = challenges.keys().next().value as string | undefined;
          if (!oldest) break;
          challenges.delete(oldest);
        }
        const sameAdmin = [...challenges.entries()]
          .filter(([, value]) => value.authUid === context.principal.authUid)
          .sort((left, right) => left[1].expiresAt.getTime() - right[1].expiresAt.getTime());
        while (sameAdmin.length >= MAX_CHALLENGES_PER_ADMIN) {
          const oldest = sameAdmin.shift();
          if (oldest) challenges.delete(oldest[0]);
        }
        const challengeId = issueId();
        challenges.set(challengeId, {
          authUid: context.principal.authUid,
          sid: context.sid,
          sessionRef: context.principal.sessionRef,
          maintenanceGeneration: context.maintenanceGeneration.toString(),
          factorId: factor.factorId,
          factorGeneration: factor.generation,
          subject: resolved.subject,
          targetLabel: resolved.targetLabel,
          expiresAt
        });
        return {
          challengeId,
          expiresAt: expiresAt.toISOString(),
          subject: resolved.subject,
          targetLabel: resolved.targetLabel
        };
      }

      if (!UUID_RE.test(request.challengeId) || !/^\d{6}$/u.test(request.code)) {
        throw new PlatformGrantError('INVALID_REQUEST');
      }
      const challenge = challenges.get(request.challengeId);
      if (!challenge) throw new PlatformGrantError('CHALLENGE_REQUIRED');
      assertChallengeBinding(context, challenge, at);
      const { factor, timeStep, buckets } = await verifyCode(context, request.code, requestInfo.clientIp);
      if (factor.factorId !== challenge.factorId || factor.generation !== challenge.factorGeneration) {
        challenges.delete(request.challengeId);
        throw new PlatformGrantError('FACTOR_CHANGED');
      }
      const policy = grantPolicies[challenge.subject.capability];
      const expiresAt = new Date(Math.min(at.getTime() + policy.lifetimeMs, context.deadline.getTime()));
      if (expiresAt.getTime() <= at.getTime()) throw new PlatformGrantError('SESSION_EXPIRED');
      const grantId = issueId();
      const result = await input.repository.issueGrant({
        grantId,
        authUid: context.principal.authUid,
        sid: context.sid,
        factorId: factor.factorId,
        factorGeneration: factor.generation,
        subject: challenge.subject,
        reusable: policy.reusable,
        expiresAt,
        timeStep,
        buckets,
        now: at
      });
      if (result === 'rate_limited') throw new PlatformGrantError('RATE_LIMITED');
      if (result === 'replayed') {
        challenges.delete(request.challengeId);
        throw new PlatformGrantError('TOTP_REPLAYED');
      }
      if (result === 'factor_changed') {
        challenges.delete(request.challengeId);
        throw new PlatformGrantError('FACTOR_CHANGED');
      }
      challenges.delete(request.challengeId);
      return {
        grantId,
        expiresAt: expiresAt.toISOString(),
        subject: challenge.subject,
        reusable: policy.reusable
      };
    },

    async requestRotate(context, code, requestInfo = { clientIp: 'unknown' }) {
      const at = now();
      const { factor, timeStep, buckets } = await verifyCode(context, code, requestInfo.clientIp);
      const expiresAt = new Date(at.getTime() + ROTATE_REQUEST_TTL_MS);
      const result = await input.repository.createRotateRequest({
        requestId: issueId(),
        authUid: context.principal.authUid,
        factorId: factor.factorId,
        factorGeneration: factor.generation,
        timeStep,
        buckets,
        requestedAt: at,
        expiresAt
      });
      if (result === 'rate_limited') throw new PlatformGrantError('RATE_LIMITED');
      if (result === 'replayed') throw new PlatformGrantError('TOTP_REPLAYED');
      if (result === 'factor_changed') throw new PlatformGrantError('FACTOR_CHANGED');
      return {
        requested: true,
        expiresAt: expiresAt.toISOString()
      };
    },

    async authorizePlatformGrant({ ctx, grantId, subject, now: at, transaction }) {
      validateSubject(subject);
      assertContext(ctx, at);
      if (!UUID_RE.test(grantId)) throw new PlatformGrantError('GRANT_REQUIRED');
      const { rows } = await transaction.query<{
        factorGeneration: number | string;
        expiresAt: Date | string;
        reusable: boolean;
      }>(
        `SELECT g.factor_generation AS "factorGeneration", g.expires_at AS "expiresAt", g.reusable
           FROM ops_platform_grants g
           JOIN ops_platform_totp_factors f
             ON f.factor_id = g.factor_id AND f.generation = g.factor_generation
          WHERE g.grant_id = $1 AND g.auth_uid = $2 AND g.session_id = $3
            AND g.capability = $4 AND g.target_key = $5 AND g.subject_digest = $6
            AND g.revoked_at IS NULL AND g.consumed_at IS NULL AND g.expires_at > $7
            AND f.state = 'active' AND f.auth_uid = g.auth_uid
          FOR SHARE OF g, f`,
        [grantId, ctx.principal.authUid, ctx.sid, subject.capability, subject.targetKey, subject.subjectDigest, at]
      );
      const row = rows[0];
      const factorGeneration = positiveInteger(row?.factorGeneration);
      const expiresAt = dateValue(row?.expiresAt);
      if (!row || !factorGeneration || !expiresAt) throw new PlatformGrantError('GRANT_REQUIRED');
      if (!row.reusable) throw new PlatformGrantError('GRANT_NOT_REUSABLE');
      if (expiresAt.getTime() > ctx.deadline.getTime()) throw new PlatformGrantError('GRANT_EXPIRED');
      return { factorGeneration, expiresAt };
    },

    async consumePlatformGrant({ ctx, grantId, subject, now: at, transaction }) {
      validateSubject(subject);
      assertContext(ctx, at);
      if (!UUID_RE.test(grantId)) throw new PlatformGrantError('GRANT_REQUIRED');
      const { rows } = await transaction.query<{
        factorGeneration: number | string;
        expiresAt: Date | string;
        reusable: boolean;
      }>(
        `SELECT g.factor_generation AS "factorGeneration", g.expires_at AS "expiresAt", g.reusable
           FROM ops_platform_grants g
           JOIN ops_platform_totp_factors f
             ON f.factor_id = g.factor_id AND f.generation = g.factor_generation
          WHERE g.grant_id = $1 AND g.auth_uid = $2 AND g.session_id = $3
            AND g.capability = $4 AND g.target_key = $5 AND g.subject_digest = $6
            AND g.revoked_at IS NULL AND g.consumed_at IS NULL AND g.expires_at > $7
            AND f.auth_uid = g.auth_uid AND f.state = 'active'
          FOR UPDATE OF g, f`,
        [grantId, ctx.principal.authUid, ctx.sid, subject.capability, subject.targetKey, subject.subjectDigest, at]
      );
      const row = rows[0];
      const factorGeneration = positiveInteger(row?.factorGeneration);
      const expiresAt = dateValue(row?.expiresAt);
      if (!row || !factorGeneration || !expiresAt) throw new PlatformGrantError('GRANT_REQUIRED');
      if (row.reusable) throw new PlatformGrantError('GRANT_NOT_ONE_TIME');
      if (expiresAt.getTime() > ctx.deadline.getTime()) throw new PlatformGrantError('GRANT_EXPIRED');
      const consumed = await transaction.query(
        `UPDATE ops_platform_grants SET consumed_at = $2
          WHERE grant_id = $1 AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > $2
          RETURNING grant_id`,
        [grantId, at]
      );
      if (!consumed.rows.length) throw new PlatformGrantError('GRANT_REQUIRED');
      return { factorGeneration, expiresAt };
    }
  };
}

export function toStaffOpsContext(input: {
  principal: BrokerPrincipal;
  gate: SystemGate;
  requestId: string;
}): StaffOpsContext {
  const generation = BigInt(input.gate.maintenance_generation);
  if (!Number.isFinite(input.principal.deadline.getTime()) || !input.requestId || generation < 0n) {
    throw new PlatformGrantError('INVALID_REQUEST');
  }
  return {
    principal: input.principal.ref,
    sid: input.principal.sid,
    deadline: input.principal.deadline,
    maintenanceGeneration: generation,
    requestId: input.requestId
  };
}

export function opsGrantDigest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
