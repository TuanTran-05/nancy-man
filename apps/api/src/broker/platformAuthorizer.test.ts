import { createHash } from 'node:crypto';

import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { signPlatformAssertion } from '../../../../packages/contracts/src/platformAssertion.js';
import {
  createBrokerSessionRecheck,
  createPlatformAuthorizer,
  type SystemGate
} from './platformAuthorizer.js';

const SECRET = 'test-secret-platform-console-v1';
const KID = 'platform-console-v1';
const NOW = new Date('2026-12-09T10:00:00.000Z');
const OPEN_GATE: SystemGate = {
  freeze: false,
  maintenance_on: false,
  maintenance_generation: 0n,
  session_pass_valid: false
};
type Verification = {
  active: boolean;
  isAdmin: boolean;
  deadline: Date;
  mustChangePassword: boolean;
};
const GOOD: Verification = {
  active: true,
  isAdmin: true,
  deadline: new Date(NOW.getTime() + 3_600_000),
  mustChangePassword: false
};

let counter = 0;
function request(
  overrides: { method?: string; url?: string; body?: Buffer; sid?: string; sub?: string; tamper?: boolean } = {}
): express.Request {
  counter += 1;
  const method = overrides.method ?? 'GET';
  const url = overrides.url ?? '/broker/v1/issues?limit=10';
  const body = overrides.body ?? Buffer.alloc(0);
  const sid = overrides.sid ?? 'sess_1';
  const sub = overrides.sub ?? 'uid_abc123XYZ';
  const nonce = `nonce_${String(counter).padStart(20, '0')}`;
  const timestamp = NOW.toISOString();
  const signature = signPlatformAssertion({
    method, pathWithQuery: url, timestamp, nonce, body, kid: KID, sub, sid, role: 'admin', secret: SECRET
  });
  const headers: Record<string, string> = {
    'x-ops-assertion-kid': KID,
    'x-ops-assertion-ts': timestamp,
    'x-ops-assertion-nonce': nonce,
    'x-ops-assertion-sub': sub,
    'x-ops-assertion-sid': sid,
    'x-ops-assertion-role': 'admin',
    'x-ops-assertion-sig': overrides.tamper ? signature.replace(/.$/u, '0') : signature
  };
  return { method, originalUrl: url, headers, body } as unknown as express.Request;
}

function build(
  options: {
    verify?: (sid: string, sub: string) => Promise<Verification | null>;
    gate?: (sid: string) => Promise<SystemGate>;
    consume?: (nonce: string, expiresAt: Date) => Promise<boolean>;
    clock?: { now: Date };
    cacheMs?: number;
  } = {}
) {
  const clock = options.clock ?? { now: NOW };
  const verify = vi.fn(options.verify ?? (async () => GOOD));
  const readSystemGate = vi.fn(options.gate ?? (async () => OPEN_GATE));
  const seen = new Set<string>();
  const consume = vi.fn(
    options.consume ??
      (async (nonce: string) => {
        if (seen.has(nonce)) return false;
        seen.add(nonce);
        return true;
      })
  );
  const authorize = createPlatformAuthorizer({
    secrets: { [KID]: SECRET },
    nonces: { consume },
    verifier: { verify },
    readSystemGate,
    now: () => clock.now,
    ...(options.cacheMs === undefined ? {} : { cacheMs: options.cacheMs })
  });
  return { authorize, verify, readSystemGate, consume, clock };
}

const READ = { mutation: false, maxBodyBytes: 65536 } as const;
const WRITE = { mutation: true, maxBodyBytes: 65536 } as const;

afterEach(() => vi.useRealTimers());

describe('createPlatformAuthorizer', () => {
  it('accepts a valid assertion for an active admin and returns principal and gate', async () => {
    const { authorize } = build();
    const result = await authorize(request(), READ);
    expect(result).toEqual({
      ok: true,
      principal: {
        ref: {
          kind: 'platform_staff',
          authUid: 'uid_abc123XYZ',
          sessionRef: createHash('sha256').update('ops-sess-v1:sess_1').digest('hex')
        },
        sid: 'sess_1',
        deadline: GOOD.deadline
      },
      gate: OPEN_GATE
    });
  });

  it('invalid assertion => 401 ASSERTION_INVALID', async () => {
    const { authorize, verify } = build();
    expect(await authorize(request({ tamper: true }), READ)).toEqual({ ok: false, status: 401, code: 'ASSERTION_INVALID' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('missing assertion headers => 401 ASSERTION_INVALID', async () => {
    const { authorize } = build();
    const req = { method: 'GET', originalUrl: '/broker/v1/issues', headers: {}, body: undefined } as unknown as express.Request;
    expect(await authorize(req, READ)).toEqual({ ok: false, status: 401, code: 'ASSERTION_INVALID' });
  });

  it('replayed nonce => 401 ASSERTION_INVALID', async () => {
    const { authorize } = build();
    const req = request();
    expect((await authorize(req, READ)).ok).toBe(true);
    expect(await authorize(req, READ)).toEqual({ ok: false, status: 401, code: 'ASSERTION_INVALID' });
  });

  it('body above maxBodyBytes => 401 ASSERTION_INVALID', async () => {
    const { authorize } = build();
    const req = request({ method: 'POST', url: '/broker/v1/x', body: Buffer.alloc(11) });
    expect(await authorize(req, { mutation: true, maxBodyBytes: 10 })).toEqual({ ok: false, status: 401, code: 'ASSERTION_INVALID' });
  });

  it('nonce store failure => 503 SESSION_CHECK_UNAVAILABLE', async () => {
    const { authorize } = build({ consume: async () => { throw new Error('pg down'); } });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' });
  });

  it('verifier unavailable => 503 SESSION_CHECK_UNAVAILABLE (not 200, not 401)', async () => {
    const { authorize } = build({ verify: async () => { throw new Error('connect ECONNREFUSED'); } });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' });
  });

  it('verifier timeout after 1500 ms => 503 SESSION_CHECK_UNAVAILABLE', async () => {
    vi.useFakeTimers();
    const { authorize } = build({ verify: () => new Promise(() => undefined) });
    const pending = authorize(request(), READ);
    await vi.advanceTimersByTimeAsync(1499);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await pending).toEqual({ ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' });
  });

  it('no verifier row or active=false => 401 SESSION_INACTIVE', async () => {
    expect(await build({ verify: async () => null }).authorize(request(), READ)).toEqual({ ok: false, status: 401, code: 'SESSION_INACTIVE' });
    expect(await build({ verify: async () => ({ ...GOOD, active: false }) }).authorize(request(), READ)).toEqual({ ok: false, status: 401, code: 'SESSION_INACTIVE' });
  });

  it('isAdmin=false (office) => 403 NOT_ADMIN', async () => {
    const { authorize } = build({ verify: async () => ({ ...GOOD, isAdmin: false }) });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 403, code: 'NOT_ADMIN' });
  });

  it('mustChangePassword => 403 PASSWORD_CHANGE_REQUIRED', async () => {
    const { authorize } = build({ verify: async () => ({ ...GOOD, mustChangePassword: true }) });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
  });

  it('deadline already passed => 401 SESSION_INACTIVE', async () => {
    const { authorize } = build({ verify: async () => ({ ...GOOD, deadline: new Date(NOW.getTime() - 1) }) });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 401, code: 'SESSION_INACTIVE' });
  });

  it('maintenance on without pass => 403 MAINTENANCE_PASS_REQUIRED (reads too)', async () => {
    const { authorize } = build({ gate: async () => ({ ...OPEN_GATE, maintenance_on: true, maintenance_generation: 5n }) });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 403, code: 'MAINTENANCE_PASS_REQUIRED' });
  });

  it('maintenance on with a valid session pass => ok and gate is returned', async () => {
    const gate = { ...OPEN_GATE, maintenance_on: true, maintenance_generation: 5n, session_pass_valid: true };
    const result = await build({ gate: async () => gate }).authorize(request(), READ);
    expect(result.ok && result.gate).toEqual(gate);
  });

  it('gate read error => 503 SESSION_CHECK_UNAVAILABLE', async () => {
    const { authorize } = build({ gate: async () => { throw new Error('boom'); } });
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' });
  });

  it('cache hit within 10s for reads, and expires after 10s', async () => {
    const { authorize, verify, readSystemGate, clock } = build();
    await authorize(request(), READ);
    await authorize(request(), READ);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(readSystemGate).toHaveBeenCalledTimes(1);
    clock.now = new Date(NOW.getTime() + 10_001);
    await authorize(request(), READ);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('revoked admin is rejected on the first request after the cache expires', async () => {
    let active = true;
    const { authorize, clock } = build({ verify: async () => ({ ...GOOD, active }) });
    expect((await authorize(request(), READ)).ok).toBe(true);
    active = false;
    expect((await authorize(request(), READ)).ok).toBe(true); // still cached (<=10s)
    clock.now = new Date(NOW.getTime() + 10_001);
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 401, code: 'SESSION_INACTIVE' });
  });

  it('mutation is never cached and never served from cache', async () => {
    const { authorize, verify, readSystemGate } = build();
    await authorize(request(), READ);
    await authorize(request({ method: 'POST', url: '/broker/v1/x' }), WRITE);
    await authorize(request({ method: 'POST', url: '/broker/v1/x' }), WRITE);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(readSystemGate).toHaveBeenCalledTimes(3);
  });

  it('fresh reads bypass the cache', async () => {
    const { authorize, verify } = build();
    await authorize(request(), READ);
    await authorize(request(), { ...READ, fresh: true });
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('deadline earlier than cache TTL wins', async () => {
    const { authorize, verify, clock } = build({ verify: async () => ({ ...GOOD, deadline: new Date(NOW.getTime() + 3_000) }) });
    await authorize(request(), READ);
    clock.now = new Date(NOW.getTime() + 3_500); // past deadline but inside 10s
    expect(await authorize(request(), READ)).toEqual({ ok: false, status: 401, code: 'SESSION_INACTIVE' });
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('cache key is (sid, sub): another session does not reuse it', async () => {
    const { authorize, verify } = build();
    await authorize(request({ sid: 'sess_1' }), READ);
    await authorize(request({ sid: 'sess_2' }), READ);
    await authorize(request({ sid: 'sess_1', sub: 'uid_other' }), READ);
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it('configurable cacheMs is capped at 10s', async () => {
    const { authorize, verify, clock } = build({ cacheMs: 60_000 });
    await authorize(request(), READ);
    clock.now = new Date(NOW.getTime() + 10_001);
    await authorize(request(), READ);
    expect(verify).toHaveBeenCalledTimes(2);
  });
});

describe('createBrokerSessionRecheck', () => {
  const principal = {
    ref: { kind: 'platform_staff' as const, authUid: 'uid_abc123XYZ', sessionRef: 'ref' },
    sid: 'sess_1',
    deadline: new Date(NOW.getTime() + 3_600_000)
  };

  it('recheck never extends the deadline', async () => {
    const recheck = createBrokerSessionRecheck({
      verifier: { verify: async () => ({ ...GOOD, deadline: new Date(NOW.getTime() + 86_400_000) }) },
      readSystemGate: async () => OPEN_GATE,
      now: () => NOW
    });
    const result = await recheck(principal);
    expect(result.ok && result.principal.deadline).toEqual(principal.deadline);
  });

  it('recheck shortens the deadline when the DB deadline is earlier', async () => {
    const earlier = new Date(NOW.getTime() + 60_000);
    const recheck = createBrokerSessionRecheck({
      verifier: { verify: async () => ({ ...GOOD, deadline: earlier }) },
      readSystemGate: async () => OPEN_GATE,
      now: () => NOW
    });
    const result = await recheck(principal);
    expect(result.ok && result.principal.deadline).toEqual(earlier);
  });

  it('recheck after revoke => 401 without consuming a nonce', async () => {
    const consume = vi.fn(async () => true);
    const recheck = createBrokerSessionRecheck({
      verifier: { verify: async () => ({ ...GOOD, active: false }) },
      readSystemGate: async () => OPEN_GATE,
      now: () => NOW
    });
    expect(await recheck(principal)).toEqual({ ok: false, status: 401, code: 'SESSION_INACTIVE' });
    expect(consume).not.toHaveBeenCalled();
  });

  it('recheck is never cached', async () => {
    const verify = vi.fn(async () => GOOD);
    const recheck = createBrokerSessionRecheck({ verifier: { verify }, readSystemGate: async () => OPEN_GATE, now: () => NOW });
    await recheck(principal);
    await recheck(principal);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('recheck maps not-admin, password change, maintenance, errors', async () => {
    const make = (v: () => Promise<Verification | null>, g: () => Promise<SystemGate> = async () => OPEN_GATE) =>
      createBrokerSessionRecheck({ verifier: { verify: v }, readSystemGate: g, now: () => NOW });
    expect(await make(async () => ({ ...GOOD, isAdmin: false }))(principal)).toEqual({ ok: false, status: 403, code: 'NOT_ADMIN' });
    expect(await make(async () => ({ ...GOOD, mustChangePassword: true }))(principal)).toEqual({ ok: false, status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
    expect(await make(async () => GOOD, async () => ({ ...OPEN_GATE, maintenance_on: true }))(principal)).toEqual({ ok: false, status: 403, code: 'MAINTENANCE_PASS_REQUIRED' });
    expect(await make(async () => { throw new Error('x'); })(principal)).toEqual({ ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' });
    expect(await make(async () => GOOD, async () => { throw new Error('x'); })(principal)).toEqual({ ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' });
  });
});
