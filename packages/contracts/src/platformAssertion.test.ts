import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalPlatformAssertion,
  signPlatformAssertion,
  verifyPlatformAssertion,
  type PlatformAssertionInput
} from './platformAssertion.js';

type Vector = {
  name: string;
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonce: string;
  body: string;
  kid: string;
  sub: string;
  sid: string;
  role: 'admin';
  canonical: string;
  signature: string;
};
const file = JSON.parse(
  readFileSync(new URL('./platformAssertion.vectors.json', import.meta.url), 'utf8')
) as { secret: string; vectors: Vector[] };

const toInput = (v: Vector): PlatformAssertionInput => ({
  method: v.method,
  pathWithQuery: v.pathWithQuery,
  timestamp: v.timestamp,
  nonce: v.nonce,
  body: Buffer.from(v.body, 'utf8'),
  kid: v.kid,
  sub: v.sub,
  sid: v.sid,
  role: v.role
});
const first = file.vectors[0]!;
const now = new Date(first.timestamp);
const secrets = { [first.kid]: file.secret };
const verify = (
  over: Partial<Parameters<typeof verifyPlatformAssertion>[0]> = {},
  input: PlatformAssertionInput = toInput(first)
) =>
  verifyPlatformAssertion({
    ...input,
    signature: first.signature,
    secrets,
    consumeNonce: async () => true,
    now,
    ...over
  });

describe('platform assertion v1', () => {
  it('has at least 6 shared vectors', () => {
    expect(file.vectors.length).toBeGreaterThanOrEqual(6);
  });

  it.each(file.vectors.map((v) => [v.name, v] as const))(
    'matches shared vector %s',
    async (_n, v) => {
      expect(canonicalPlatformAssertion(toInput(v))).toBe(v.canonical);
      expect(signPlatformAssertion({ ...toInput(v), secret: file.secret })).toBe(v.signature);
      const consumeNonce = vi.fn(async () => true);
      await expect(
        verifyPlatformAssertion({
          ...toInput(v),
          signature: v.signature,
          secrets: { [v.kid]: file.secret },
          consumeNonce,
          now: new Date(v.timestamp)
        })
      ).resolves.toEqual({ ok: true });
      expect(consumeNonce).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects skew >60s and accepts exactly 60s', async () => {
    await expect(verify({ now: new Date(now.getTime() + 61_000) })).resolves.toEqual({
      ok: false,
      code: 'EXPIRED_TIMESTAMP'
    });
    await expect(verify({ now: new Date(now.getTime() - 61_000) })).resolves.toEqual({
      ok: false,
      code: 'EXPIRED_TIMESTAMP'
    });
    await expect(verify({ now: new Date(now.getTime() + 60_000) })).resolves.toEqual({ ok: true });
  });

  it('rejects replay', async () => {
    const seen = new Set<string>();
    const consumeNonce = async (n: string) => (seen.has(n) ? false : (seen.add(n), true));
    await expect(verify({ consumeNonce })).resolves.toEqual({ ok: true });
    await expect(verify({ consumeNonce })).resolves.toEqual({ ok: false, code: 'REPLAYED_NONCE' });
  });

  it('does not consume the nonce when the signature is invalid', async () => {
    const consumeNonce = vi.fn(async () => true);
    await expect(verify({ consumeNonce, signature: `v1=${'0'.repeat(64)}` })).resolves.toEqual({
      ok: false,
      code: 'INVALID_SIGNATURE'
    });
    expect(consumeNonce).not.toHaveBeenCalled();
  });

  it('rejects unknown kid', async () => {
    await expect(verify({ secrets: { other: file.secret } })).resolves.toEqual({
      ok: false,
      code: 'UNKNOWN_KID'
    });
  });

  it('rejects role other than admin', async () => {
    const input = { ...toInput(first), role: 'office' as unknown as 'admin' };
    await expect(verify({}, input)).resolves.toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('rejects malformed nonce, sub, sid and non-v1 signature format', async () => {
    await expect(verify({}, { ...toInput(first), nonce: 'short' })).resolves.toEqual({
      ok: false,
      code: 'INVALID_FIELD'
    });
    await expect(verify({}, { ...toInput(first), sub: '' })).resolves.toEqual({
      ok: false,
      code: 'INVALID_FIELD'
    });
    await expect(verify({}, { ...toInput(first), sid: 'a\nb' })).resolves.toEqual({
      ok: false,
      code: 'INVALID_FIELD'
    });
    await expect(verify({ signature: 'v2=abc' })).resolves.toEqual({
      ok: false,
      code: 'INVALID_SIGNATURE'
    });
  });

  it('rejects a body larger than 64KiB by default and honours maxBodyBytes', async () => {
    const big = { ...toInput(first), body: Buffer.alloc(65537, 0x61) };
    await expect(verify({}, big)).resolves.toEqual({ ok: false, code: 'BODY_TOO_LARGE' });
    const exact = { ...toInput(first), body: Buffer.alloc(65536, 0x61) };
    // body size is checked before the signature, so a bad signature proves it passed the size gate
    await expect(verify({}, exact)).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
    await expect(verify({ maxBodyBytes: 131072 }, big)).resolves.toEqual({
      ok: false,
      code: 'INVALID_SIGNATURE'
    });
    await expect(verify({ maxBodyBytes: 10 }, exact)).resolves.toEqual({
      ok: false,
      code: 'BODY_TOO_LARGE'
    });
  });

  it('binds every field: changing any signed field breaks the signature', async () => {
    const base = toInput(first);
    const mutations: Partial<PlatformAssertionInput>[] = [
      { method: 'POST' },
      { pathWithQuery: '/api/v1/admin/ops/issues?a=0&a=1&b=3' },
      { nonce: 'nonce_ABCDEFGHIJKLMNOQ' },
      { body: Buffer.from('x') },
      { sub: 'platform_staff:u_124' },
      { sid: 'b'.repeat(64) }
    ];
    for (const m of mutations) {
      await expect(verify({}, { ...base, ...m })).resolves.toMatchObject({ ok: false });
    }
  });
});
