// Platform-delegated authorizer for the Ops broker (OM-12c).
// Verifies the signed assertion (OM-12a), then re-checks the staff session and system gate in the Platform DB (OM-11).
import { createHash } from 'node:crypto';

import type express from 'express';

import {
  verifyPlatformAssertion,
  type PlatformAssertionInput
} from '../../../../packages/contracts/src/platformAssertion.js';

export type BrokerPrincipal = {
  ref: { kind: 'platform_staff'; authUid: string; sessionRef: string };
  sid: string;
  deadline: Date;
  displayName?: string;
};

export type SystemGate = {
  freeze: boolean;
  maintenance_on: boolean;
  maintenance_generation: bigint;
  session_pass_valid: boolean;
};
export type ReadSystemGate = (sid: string) => Promise<SystemGate>;

export type StaffSessionVerification = {
  active: boolean;
  isAdmin: boolean;
  deadline: Date;
  mustChangePassword: boolean;
};
export type StaffSessionVerify = (sid: string, sub: string) => Promise<StaffSessionVerification | null>;
/** Cookie path used only by the direct same-origin TOTP routes on the broker listener. */
export type StaffCookieVerification = StaffSessionVerification & { authUid: string; sid: string };
export type StaffCookieVerify = (tokenHash: string) => Promise<StaffCookieVerification | null>;

type Failure = { ok: false; status: 401 | 403 | 503; code: string };

export type BrokerAuthorizer = (
  req: express.Request,
  opts: { mutation: boolean; fresh?: boolean; maxBodyBytes: number }
) => Promise<{ ok: true; principal: BrokerPrincipal; gate: SystemGate } | Failure>;

export type BrokerSessionRecheck = (
  principal: BrokerPrincipal
) => Promise<{ ok: true; principal: BrokerPrincipal } | Failure>;

export const SESSION_CACHE_MAX_MS = 10_000;
export const SESSION_CHECK_TIMEOUT_MS = 1500;

const UNAVAILABLE: Failure = { ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' };
const INVALID: Failure = { ok: false, status: 401, code: 'ASSERTION_INVALID' };
const INACTIVE: Failure = { ok: false, status: 401, code: 'SESSION_INACTIVE' };

class CheckTimeout extends Error {}

async function withTimeout<T>(work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CheckTimeout('session check timed out')), SESSION_CHECK_TIMEOUT_MS);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function sessionRefFor(sid: string): string {
  return createHash('sha256').update(`ops-sess-v1:${sid}`).digest('hex');
}

function headerValue(req: express.Request, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function judge(
  verification: StaffSessionVerification | null,
  gate: SystemGate,
  now: Date
): Failure | undefined {
  if (!verification || !verification.active || verification.deadline.getTime() <= now.getTime()) return INACTIVE;
  if (!verification.isAdmin) return { ok: false, status: 403, code: 'NOT_ADMIN' };
  if (verification.mustChangePassword) return { ok: false, status: 403, code: 'PASSWORD_CHANGE_REQUIRED' };
  if (gate.maintenance_on && !gate.session_pass_valid) {
    return { ok: false, status: 403, code: 'MAINTENANCE_PASS_REQUIRED' };
  }
  return undefined;
}

type Checked = { ok: true; verification: StaffSessionVerification; gate: SystemGate } | Failure;

export function createPlatformAuthorizer(input: {
  secrets: Record<string, string>;
  nonces: { consume(nonce: string, expiresAt: Date): Promise<boolean> };
  verifier: { verify: StaffSessionVerify };
  readSystemGate: ReadSystemGate;
  cacheMs?: number;
  now?: () => Date;
}): BrokerAuthorizer {
  const now = input.now ?? (() => new Date());
  const cacheMs = Math.min(input.cacheMs ?? SESSION_CACHE_MAX_MS, SESSION_CACHE_MAX_MS);
  // Positive entries only; never written for mutation/fresh requests.
  const cache = new Map<string, { verification: StaffSessionVerification; gate: SystemGate; until: number }>();

  async function fetchState(sid: string, sub: string): Promise<Checked> {
    let verification: StaffSessionVerification | null;
    let gate: SystemGate;
    try {
      verification = await withTimeout(() => input.verifier.verify(sid, sub));
      if (!verification) return INACTIVE;
      gate = await withTimeout(() => input.readSystemGate(sid));
    } catch {
      return UNAVAILABLE;
    }
    return { ok: true, verification, gate };
  }

  return async (req, opts) => {
    const kid = headerValue(req, 'x-ops-assertion-kid');
    const timestamp = headerValue(req, 'x-ops-assertion-ts');
    const nonce = headerValue(req, 'x-ops-assertion-nonce');
    const sub = headerValue(req, 'x-ops-assertion-sub');
    const sid = headerValue(req, 'x-ops-assertion-sid');
    const role = headerValue(req, 'x-ops-assertion-role');
    const signature = headerValue(req, 'x-ops-assertion-sig');
    if (!kid || !timestamp || !nonce || !sub || !sid || !role || !signature) return INVALID;

    let nonceStoreFailed = false;
    let verdict;
    try {
      verdict = await verifyPlatformAssertion({
        method: req.method,
        pathWithQuery: req.originalUrl,
        timestamp,
        nonce,
        body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        kid,
        sub,
        sid,
        role: role as PlatformAssertionInput['role'],
        signature,
        secrets: input.secrets,
        maxBodyBytes: opts.maxBodyBytes,
        now: now(),
        consumeNonce: async (value, expiresAt) => {
          try {
            return await input.nonces.consume(value, expiresAt);
          } catch (error) {
            nonceStoreFailed = true;
            throw error;
          }
        }
      });
    } catch {
      return nonceStoreFailed ? UNAVAILABLE : INVALID;
    }
    if (!verdict.ok) return INVALID;

    const useCache = !opts.mutation && !opts.fresh;
    const key = `${sid}\n${sub}`;
    const current = now();
    let state: Checked;
    const hit = useCache ? cache.get(key) : undefined;
    if (hit && hit.until > current.getTime() && hit.verification.deadline.getTime() > current.getTime()) {
      state = { ok: true, verification: hit.verification, gate: hit.gate };
    } else {
      cache.delete(key);
      state = await fetchState(sid, sub);
      if (state.ok && useCache) {
        const ttl = Math.min(cacheMs, state.verification.deadline.getTime() - now().getTime());
        const failure = judge(state.verification, state.gate, now());
        if (!failure && ttl > 0) {
          cache.set(key, { verification: state.verification, gate: state.gate, until: now().getTime() + ttl });
        }
      }
    }
    if (!state.ok) return state;
    const failure = judge(state.verification, state.gate, now());
    if (failure) return failure;
    return {
      ok: true,
      principal: {
        ref: { kind: 'platform_staff', authUid: sub, sessionRef: sessionRefFor(sid) },
        sid,
        deadline: state.verification.deadline
      },
      gate: state.gate
    };
  };
}

/** Re-check for long-lived streams (SSE): no cache, no nonce, the deadline can only shrink. */
export function createBrokerSessionRecheck(input: {
  verifier: { verify: StaffSessionVerify };
  readSystemGate: ReadSystemGate;
  now?: () => Date;
}): BrokerSessionRecheck {
  const now = input.now ?? (() => new Date());
  return async (principal) => {
    let verification: StaffSessionVerification | null;
    let gate: SystemGate;
    try {
      verification = await withTimeout(() => input.verifier.verify(principal.sid, principal.ref.authUid));
      if (!verification) return INACTIVE;
      gate = await withTimeout(() => input.readSystemGate(principal.sid));
    } catch {
      return UNAVAILABLE;
    }
    const failure = judge(verification, gate, now());
    if (failure) return failure;
    const deadline = new Date(Math.min(principal.deadline.getTime(), verification.deadline.getTime()));
    if (deadline.getTime() <= now().getTime()) return INACTIVE;
    return { ok: true, principal: { ...principal, deadline } };
  };
}
