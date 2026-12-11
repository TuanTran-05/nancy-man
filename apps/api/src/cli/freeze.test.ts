import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createInMemoryReservationStore } from '../runtime/freezeGate.testing.js';
import { createFreezeCommand, createReservationCloser, type FreezeCliDeps } from './freeze.js';
import { withFlock } from './fileLock.js';
import type { OpsFreezeControl } from './opsFreezeCli.js';

type Drain = { state: 'on' | 'off' | 'unknown'; since: string | null; inflight: number };

function harness(overrides: Partial<FreezeCliDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-cli-'));
  let clock = Date.parse('2026-12-09T10:00:00.000Z');
  const state = {
    live: false,
    liveError: false,
    drain: { state: 'off', since: null, inflight: 0 } as Drain | Error,
    setCalls: [] as Array<{ enabled: boolean; reason: string }>,
    audits: [] as Array<Record<string, unknown>>
  };
  const store = createInMemoryReservationStore({ now: () => new Date(clock) });
  const out: string[] = [];
  const err: string[] = [];
  const control: OpsFreezeControl = {
    set: async (enabled, reason) => {
      state.setCalls.push({ enabled, reason });
      state.live = enabled;
    },
    read: async () => {
      if (state.liveError) throw new Error('verifier down');
      return { enabled: state.live, activeReservations: await store.countActive(), fenceVerified: true };
    },
    preflight: async () => ({ allowed: true })
  };
  const deps: FreezeCliDeps = {
    store,
    lockPath: join(dir, 'activate.lock'),
    lastOnPath: join(dir, 'freeze-last-on'),
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    readLive: async () => {
      if (state.liveError) throw new Error('verifier down');
      return state.live;
    },
    control,
    operatorId: 'test-operator',
    readDrain: async () => {
      if (state.drain instanceof Error) throw state.drain;
      return state.drain;
    },
    closeReservation: createReservationCloser({
      store,
      audit: async (entry) => void state.audits.push(entry)
    }),
    withLock: async (_path, _timeoutMs, work) => work(),
    ...overrides
  };
  const run = (args: string[]) =>
    createFreezeCommand(deps)(args, { stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { deps, state, store, out, err, run, dir, tick: (ms: number) => (clock += ms), nowIso: () => new Date(clock).toISOString() };
}

describe('freeze status', () => {
  it('lists open reservations including stale and ambiguous ones', async () => {
    const h = harness();
    const a = await h.store.insert('workflow', 'legacy:a');
    const b = await h.store.insert('config_apply', 'legacy:b');
    await h.store.markAmbiguous(b.id);
    h.tick(61_000);
    expect(await h.run(['status'])).toBe(0);
    const text = h.out.join('\n');
    expect(text).toContain('active=2');
    expect(text).toMatch(new RegExp(`${a.id}.*workflow.*stale`));
    expect(text).toMatch(new RegExp(`${b.id}.*config_apply.*ambiguous`));
  });

  it('--live prints the direct read; an unreadable flag exits 5', async () => {
    const h = harness();
    h.state.live = true;
    expect(await h.run(['status', '--live'])).toBe(0);
    expect(h.out).toEqual(['on']);
    h.state.liveError = true;
    expect(await h.run(['status', '--live'])).toBe(5);
    expect(h.err.join('\n')).toContain('FREEZE_STATE_UNKNOWN');
  });
});

describe('freeze on/off', () => {
  it('on requires --reason, records the pre-update mark T in freeze-last-on and sets the flag', async () => {
    const h = harness();
    expect(await h.run(['on'])).toBe(2);
    const before = h.nowIso();
    expect(await h.run(['on', '--reason', 'maintenance window'])).toBe(0);
    expect(readFileSync(h.deps.lastOnPath, 'utf8').trim()).toBe(before);
    expect(h.state.setCalls).toEqual([{ enabled: true, reason: 'maintenance window' }]);
  });

  it('freeze on takes /run/edutrack-ops/activate.lock (real flock): busy lock => exit 3, flag untouched', async () => {
    const h = harness({ withLock: withFlock });
    writeFileSync(h.deps.lockPath, '');
    const holder = spawn('flock', ['-x', h.deps.lockPath, 'sleep', '5'], { stdio: 'ignore', detached: true });
    await new Promise((r) => setTimeout(r, 300));
    try {
      expect(await h.run(['on', '--reason', 'x y z', '--lock-timeout', '0.3'])).toBe(3);
      expect(h.state.setCalls).toEqual([]);
    } finally {
      process.kill(-holder.pid!, 'SIGKILL'); // flock and its sleep child
      await new Promise((r) => holder.once('exit', r));
    }
    expect(await h.run(['on', '--reason', 'x y z', '--lock-timeout', '2'])).toBe(0);
    expect(h.state.setCalls).toHaveLength(1);
  });
});

describe('freeze wait-drain', () => {
  async function armed(h: ReturnType<typeof harness>) {
    await h.run(['on', '--reason', 'window']);
    const t = readFileSync(h.deps.lastOnPath, 'utf8').trim();
    h.state.drain = { state: 'on', since: t, inflight: 0 };
    return t;
  }

  it('returns 0 only when no reservation, ops-web on with the right since and inflight 0 (works with no webhook traffic)', async () => {
    const h = harness();
    await armed(h);
    expect(await h.run(['wait-drain', '--timeout', '5'])).toBe(0);
  });

  it('does not return while a stale-heartbeat reservation exists', async () => {
    const h = harness();
    await armed(h);
    await h.store.insert('workflow', 'legacy:dead');
    h.tick(120_000);
    expect(await h.run(['wait-drain', '--timeout', '3'])).toBe(1);
    expect(h.err.join('\n')).toContain('reservations');
  });

  it('blocks while an apply run is still running (open reconciled reservation), passes once closed', async () => {
    const h = harness();
    await armed(h);
    const r = await h.store.insert('config_apply', 'legacy:c');
    await h.store.setSubjectRef(r.id, 'run-1');
    expect(await h.run(['wait-drain', '--timeout', '2'])).toBe(1);
    await h.store.finish(r.id, 'run_terminal');
    expect(await h.run(['wait-drain', '--timeout', '2'])).toBe(0);
  });

  it('fails while ops-web freeze-drain is unreachable', async () => {
    const h = harness();
    await armed(h);
    h.state.drain = new Error('ECONNREFUSED');
    expect(await h.run(['wait-drain', '--timeout', '3'])).toBe(1);
    expect(h.err.join('\n')).toContain('ops-web');
  });

  it('requires inflight 0 and state on', async () => {
    const h = harness();
    const t = await armed(h);
    h.state.drain = { state: 'on', since: t, inflight: 1 };
    expect(await h.run(['wait-drain', '--timeout', '2'])).toBe(1);
    h.state.drain = { state: 'unknown', since: null, inflight: 0 };
    expect(await h.run(['wait-drain', '--timeout', '2'])).toBe(1);
  });

  it('ON->OFF->ON within 2s: the drain for the second ON requires the new since; the old since is rejected', async () => {
    const h = harness();
    await h.run(['on', '--reason', 'first']);
    const firstT = readFileSync(h.deps.lastOnPath, 'utf8').trim();
    h.state.drain = { state: 'on', since: firstT, inflight: 0 }; // ops-web observed the first ON
    h.tick(400);
    await h.run(['off', '--reason', 'oops']);
    h.tick(400);
    await h.run(['on', '--reason', 'second']);
    const secondT = readFileSync(h.deps.lastOnPath, 'utf8').trim();
    expect(Date.parse(secondT) - Date.parse(firstT)).toBeLessThan(2_000);
    expect(await h.run(['wait-drain', '--timeout', '3'])).toBe(1); // still the old since
    h.state.drain = { state: 'on', since: secondT, inflight: 0 };
    expect(await h.run(['wait-drain', '--timeout', '3'])).toBe(0);
  });

  it('fails when the flag is no longer on or freeze-last-on is missing', async () => {
    const h = harness();
    expect(await h.run(['wait-drain', '--timeout', '1'])).toBe(1);
    await armed(h);
    h.state.live = false;
    expect(await h.run(['wait-drain', '--timeout', '2'])).toBe(1);
  });
});

describe('freeze reconcile', () => {
  it('closes a stale reservation and records an audit entry with the reason', async () => {
    const h = harness();
    const r = await h.store.insert('config_apply', 'legacy:c');
    await h.store.markAmbiguous(r.id);
    h.tick(120_000);
    expect(await h.run(['reconcile', '--id', r.id])).toBe(2);
    expect(await h.run(['reconcile', '--id', r.id, '--reason', 'agent unit restarted'])).toBe(0);
    expect(await h.store.countActive()).toBe(0);
    expect(h.store.rows()[0]).toMatchObject({ finishedReason: 'operator_reconciled' });
    expect(h.state.audits).toEqual([
      expect.objectContaining({
        action: 'freeze.reservation.reconciled',
        subjectId: r.id,
        metadata: expect.objectContaining({ reason: 'agent unit restarted' })
      })
    ]);
  });

  it('unknown or already closed id exits 1 without audit', async () => {
    const h = harness();
    expect(await h.run(['reconcile', '--id', '11111111-1111-4111-8111-111111111111', '--reason', 'abc'])).toBe(1);
    expect(h.state.audits).toEqual([]);
    expect(await h.run(['reconcile', '--id', 'nope', '--reason', 'abc'])).toBe(2);
  });
});
