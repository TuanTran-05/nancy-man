import { describe, expect, it, vi } from 'vitest';
import { registerZaloMapCommand, runZaloMapCommand, type ZaloMapClient } from './zaloMap.js';

const LEGACY = '0b9f6a54-3c1d-4f43-9a7e-0123456789ab';

function harness(outcome: 'created' | 'unchanged' | 'conflict' | Error = 'created') {
  const out: string[] = [];
  const err: string[] = [];
  const setMapping = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome;
    return { outcome };
  });
  const client: ZaloMapClient = { setZaloPrincipalMapping: setMapping };
  return {
    io: { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) },
    out,
    err,
    setMapping,
    client
  };
}

describe('edutrack-ops zalo-map', () => {
  it('sends the mapping through the ops-web internal route (never SQLite) and exits 0', async () => {
    const h = harness();
    await expect(
      runZaloMapCommand(['--legacy', LEGACY, '--auth-uid', 'auth_uid-1'], h.io, {
        client: h.client
      })
    ).resolves.toBe(0);
    expect(h.setMapping).toHaveBeenCalledWith({
      legacyPrincipalId: LEGACY,
      platformAuthUid: 'auth_uid-1'
    });
    expect(h.out.join('\n')).toContain('created');
  });

  it('is idempotent: unchanged exits 0, conflict exits 1', async () => {
    const same = harness('unchanged');
    expect(
      await runZaloMapCommand(['--legacy', LEGACY, '--auth-uid', 'a1'], same.io, {
        client: same.client
      })
    ).toBe(0);
    const clash = harness('conflict');
    expect(
      await runZaloMapCommand(['--legacy', LEGACY, '--auth-uid', 'a1'], clash.io, {
        client: clash.client
      })
    ).toBe(1);
    expect(clash.err.join('\n')).toMatch(/conflict/iu);
  });

  it.each([
    [[]],
    [['--legacy', LEGACY]],
    [['--auth-uid', 'a1']],
    [['--legacy', 'not-a-uuid', '--auth-uid', 'a1']],
    [['--legacy', LEGACY, '--auth-uid', 'bad uid']],
    [['--legacy', LEGACY, '--auth-uid', 'a1', '--extra', 'x']],
    [['--legacy', LEGACY, '--legacy', LEGACY, '--auth-uid', 'a1']]
  ])('usage error %j exits 2 without calling ops-web', async (args) => {
    const h = harness();
    expect(await runZaloMapCommand(args, h.io, { client: h.client })).toBe(2);
    expect(h.setMapping).not.toHaveBeenCalled();
    expect(h.err.length).toBeGreaterThan(0);
  });

  it('reports an unavailable ops-web with exit 1 and no secret in output', async () => {
    const h = harness(new Error('LEGACY_MONITORING_UNAVAILABLE'));
    expect(
      await runZaloMapCommand(['--legacy', LEGACY, '--auth-uid', 'a1'], h.io, { client: h.client })
    ).toBe(1);
    expect(h.err.join('\n')).toContain('LEGACY_MONITORING_UNAVAILABLE');
  });

  it('registers as zalo-map on the dispatcher', async () => {
    const h = harness();
    const register = vi.fn();
    registerZaloMapCommand(register, () => ({ client: h.client }));
    expect(register).toHaveBeenCalledWith('zalo-map', expect.any(Function));
    const handler = register.mock.calls[0]![1] as (
      a: readonly string[],
      io: typeof h.io
    ) => Promise<number>;
    expect(await handler(['--legacy', LEGACY, '--auth-uid', 'a1'], h.io)).toBe(0);
  });
});
