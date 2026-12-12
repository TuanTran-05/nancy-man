import { describe, expect, it, vi } from 'vitest';

import {
  FreezeError,
  createFreezeGate,
  createWriteAdmission,
  markDispatchNotSent,
  reconcileTerminalRuns,
  recoverOwnedStaleReservations,
  recoverUnclaimedPlatformConfigReservations,
  startFreezeStateWriter
} from './freezeGate.js';
import { createInMemoryReservationStore } from './freezeGate.testing.js';

function flag(initial = false) {
  const state = { frozen: initial, reads: 0, failNext: false };
  return {
    state,
    readGate: async () => {
      state.reads += 1;
      if (state.failNext) throw new Error('verifier down');
      return { freeze: state.frozen };
    }
  };
}

describe('createFreezeGate', () => {
  it('freeze state unreadable => frozen', async () => {
    const f = flag();
    f.state.failNext = true;
    const gate = createFreezeGate({ readGate: f.readGate });
    expect(await gate.isFrozen()).toBe(true);
    await expect(gate.assertWritable()).rejects.toMatchObject({
      status: 503,
      code: 'GLOBAL_WRITE_FREEZE'
    });
    await expect(gate.assertWritable()).rejects.toBeInstanceOf(FreezeError);
  });

  it('caches the answer for ttlMs (default 2000) and re-reads afterwards', async () => {
    const f = flag();
    let t = 1_000;
    const gate = createFreezeGate({ readGate: f.readGate, now: () => t });
    await gate.isFrozen();
    await gate.isFrozen();
    expect(f.state.reads).toBe(1);
    t += 2_001;
    f.state.frozen = true;
    expect(await gate.isFrozen()).toBe(true);
    expect(f.state.reads).toBe(2);
  });
});

describe('withWriteAdmission', () => {
  function setup(initialFrozen = false) {
    const f = flag(initialFrozen);
    const store = createInMemoryReservationStore();
    const admission = createWriteAdmission({ readGate: f.readGate, store, heartbeatMs: 0 });
    return { f, store, admission };
  }

  it('runs work holding a reservation and releases it afterwards (holdUntil work)', async () => {
    const { store, admission } = setup();
    const seen: number[] = [];
    const out = await admission.withWriteAdmission({
      kind: 'workflow',
      owner: 'legacy:test',
      work: async () => {
        seen.push(await store.countActive());
        return 'ok';
      }
    });
    expect(out).toBe('ok');
    expect(seen).toEqual([1]);
    expect(await store.countActive()).toBe(0);
    expect(store.rows()[0]).toMatchObject({ finishedReason: 'completed' });
  });

  it('reuses one open config apply reservation for the same stable owner', async () => {
    const { store, admission } = setup();
    const ids: string[] = [];
    const work = async (reservationId: string) => {
      await store.setSubjectRef(reservationId, 'run-stable');
      ids.push(reservationId);
      return { runId: 'run-stable' };
    };
    await admission.withWriteAdmission({
      kind: 'config_apply', owner: 'platform:config-apply:change-33',
      holdUntil: 'reconciled', work
    });
    await admission.withWriteAdmission({
      kind: 'config_apply', owner: 'platform:config-apply:change-33',
      holdUntil: 'reconciled', work
    });
    expect(ids[0]).toBe(ids[1]);
    expect(store.rows()).toHaveLength(1);
    expect(await store.countActive()).toBe(1);
  });

  it('frozen on first read => 503, no reservation, work not called', async () => {
    const { store, admission } = setup(true);
    const work = vi.fn();
    await expect(
      admission.withWriteAdmission({ kind: 'workflow', owner: 'legacy:x', work })
    ).rejects.toMatchObject({ status: 503, code: 'GLOBAL_WRITE_FREEZE' });
    expect(work).not.toHaveBeenCalled();
    expect(store.rows()).toHaveLength(0);
  });

  it('passes first read but sees freeze on second read => reservation deleted, 503, work not called', async () => {
    const { f, store } = setup();
    let reads = 0;
    const admission2 = createWriteAdmission({
      readGate: async () => {
        reads += 1;
        return { freeze: reads >= 2 };
      },
      store,
      heartbeatMs: 0
    });
    const work = vi.fn();
    await expect(
      admission2.withWriteAdmission({ kind: 'workflow', owner: 'legacy:x', work })
    ).rejects.toBeInstanceOf(FreezeError);
    expect(work).not.toHaveBeenCalled();
    expect(store.rows()).toHaveLength(0);
    expect(f.state.reads).toBe(0);
  });

  it('second read failing is treated as frozen', async () => {
    const store = createInMemoryReservationStore();
    let reads = 0;
    const admission = createWriteAdmission({
      readGate: async () => {
        reads += 1;
        if (reads === 2) throw new Error('boom');
        return { freeze: false };
      },
      store,
      heartbeatMs: 0
    });
    await expect(
      admission.withWriteAdmission({ kind: 'workflow', owner: 'legacy:x', work: vi.fn() })
    ).rejects.toBeInstanceOf(FreezeError);
    expect(store.rows()).toHaveLength(0);
  });

  it('admission committed before freeze-on is counted by a drain check (interleaving hook between insert and re-read)', async () => {
    const store = createInMemoryReservationStore();
    const flagState = { frozen: false };
    const countsSeenByDrain: number[] = [];
    const admission = createWriteAdmission({
      readGate: async () => ({ freeze: flagState.frozen }),
      store,
      heartbeatMs: 0,
      hooks: {
        afterInsert: async () => {
          flagState.frozen = true; // operator runs `freeze on` right now
          countsSeenByDrain.push(await store.countActive()); // wait-drain polls
        }
      }
    });
    await expect(
      admission.withWriteAdmission({ kind: 'workflow', owner: 'legacy:x', work: vi.fn() })
    ).rejects.toBeInstanceOf(FreezeError);
    expect(countsSeenByDrain).toEqual([1]);
    expect(await store.countActive()).toBe(0);
  });

  it('freeze flipping after the re-read keeps the reservation until work ends (drain waits)', async () => {
    const { f, store, admission } = setup();
    const during: number[] = [];
    await admission.withWriteAdmission({
      kind: 'workflow',
      owner: 'legacy:x',
      work: async () => {
        f.state.frozen = true;
        during.push(await store.countActive());
      }
    });
    expect(during).toEqual([1]);
    expect(await store.countActive()).toBe(0);
  });

  it('work error still releases a holdUntil=work reservation', async () => {
    const { store, admission } = setup();
    await expect(
      admission.withWriteAdmission({
        kind: 'workflow',
        owner: 'legacy:x',
        work: async () => {
          throw new Error('db');
        }
      })
    ).rejects.toThrow('db');
    expect(await store.countActive()).toBe(0);
  });

  it('holdUntil reconciled: keeps reservation after success with subject_ref written before work resolves', async () => {
    const { store, admission } = setup();
    await admission.withWriteAdmission({
      kind: 'config_apply',
      owner: 'legacy:change-1',
      holdUntil: 'reconciled',
      work: async (_id, ctx) => {
        await ctx.setSubjectRef('run-1');
        expect(store.rows()[0]?.subjectRef).toBe('run-1');
      }
    });
    expect(await store.countActive()).toBe(1);
    expect(store.rows()[0]).toMatchObject({ subjectRef: 'run-1', finishedAt: null });
  });

  it('reconciled: connect-refused-before-write closes as dispatch_failed', async () => {
    const { store, admission } = setup();
    await expect(
      admission.withWriteAdmission({
        kind: 'config_apply',
        owner: 'legacy:c',
        holdUntil: 'reconciled',
        work: async (_id, ctx) => {
          await ctx.setSubjectRef('run-2');
          throw markDispatchNotSent(new Error('AGENT_CONNECT_FAILED'));
        }
      })
    ).rejects.toThrow('AGENT_CONNECT_FAILED');
    expect(await store.countActive()).toBe(0);
    expect(store.rows()[0]).toMatchObject({ finishedReason: 'dispatch_failed' });
  });

  it('reconciled: timeout after request written stays ambiguous and is not closed by terminal run state', async () => {
    const { store, admission } = setup();
    await expect(
      admission.withWriteAdmission({
        kind: 'config_apply',
        owner: 'legacy:c',
        holdUntil: 'reconciled',
        work: async (_id, ctx) => {
          await ctx.setSubjectRef('run-3');
          throw new Error('CONFIG_CHANGE_AGENT_ERROR');
        }
      })
    ).rejects.toThrow('CONFIG_CHANGE_AGENT_ERROR');
    expect(store.rows()[0]?.ambiguousAt).not.toBeNull();
    expect(await store.countActive()).toBe(1);
    // the change was even marked ROLLBACK_FAILED: still ambiguous
    expect(await reconcileTerminalRuns(store, async () => true)).toBe(0);
    expect(await store.countActive()).toBe(1);
    // only an operator can close it
    expect(await store.reconcile(store.rows()[0]!.id, 'operator_reconciled')).toBe(true);
    expect(await store.countActive()).toBe(0);
  });

  it('reconciler closes a normal reconciled reservation when its run is terminal, not before', async () => {
    const { store, admission } = setup();
    await admission.withWriteAdmission({
      kind: 'config_apply',
      owner: 'legacy:c',
      holdUntil: 'reconciled',
      work: async (_id, ctx) => ctx.setSubjectRef('run-4')
    });
    expect(await reconcileTerminalRuns(store, async () => false)).toBe(0);
    expect(await store.countActive()).toBe(1);
    expect(await reconcileTerminalRuns(store, async (r) => r.subjectRef === 'run-4')).toBe(1);
    expect(await store.countActive()).toBe(0);
    expect(store.rows()[0]).toMatchObject({ finishedReason: 'run_terminal' });
  });
});

describe('stale reservations', () => {
  it('stale heartbeat still counts as active and is listed stale; never auto-closed by terminal reconcile', async () => {
    let t = Date.parse('2026-12-09T10:00:00Z');
    const store = createInMemoryReservationStore({ now: () => new Date(t) });
    const { id } = await store.insert('workflow', 'legacy:dead');
    t += 61_000;
    expect(await store.countActive()).toBe(1);
    const listed = await store.listActive(60_000);
    expect(listed[0]).toMatchObject({ id, stale: true });
    expect(await reconcileTerminalRuns(store, async () => true)).toBe(0);
    expect(await store.countActive()).toBe(1);
  });

  it('startup recovery closes only stale workflow reservations owned by this daemon (legacy:*)', async () => {
    let t = Date.parse('2026-12-09T10:00:00Z');
    const store = createInMemoryReservationStore({ now: () => new Date(t) });
    const mine = await store.insert('workflow', 'legacy:abc');
    const broker = await store.insert('workflow', 'broker:req-1');
    const apply = await store.insert('config_apply', 'legacy:change');
    t += 61_000;
    const closed = await recoverOwnedStaleReservations(store, { ownerPrefix: 'legacy:', staleMs: 60_000 });
    expect(closed).toBe(1);
    const rows = store.rows();
    expect(rows.find((r) => r.id === mine.id)?.finishedReason).toBe('owner_restarted');
    expect(rows.find((r) => r.id === broker.id)?.finishedAt).toBeNull();
    expect(rows.find((r) => r.id === apply.id)?.finishedAt).toBeNull();
  });

  it('releases only stale unclaimed Platform config reservations before IPC', async () => {
    let t = Date.parse('2026-12-09T10:00:00Z');
    const store = createInMemoryReservationStore({ now: () => new Date(t) });
    const unclaimed = await store.insert('config_apply', 'platform:config-apply:change-unclaimed');
    const claimed = await store.insert('config_apply', 'platform:config-apply:change-claimed');
    await store.setSubjectRef(claimed.id, 'run-claimed');
    const otherOwner = await store.insert('config_apply', 'legacy:apply');
    t += 61_000;

    await expect(recoverUnclaimedPlatformConfigReservations(store, { staleMs: 60_000 })).resolves.toBe(1);
    const rows = store.rows();
    expect(rows.find((row) => row.id === unclaimed.id)?.finishedReason).toBe('dispatch_failed');
    expect(rows.find((row) => row.id === claimed.id)?.finishedAt).toBeNull();
    expect(rows.find((row) => row.id === otherOwner.id)?.finishedAt).toBeNull();
  });
});

describe('startFreezeStateWriter', () => {
  it('writes off / on <since> / unknown and starts a new since for each ON period', async () => {
    const writes: string[] = [];
    let t = Date.parse('2026-12-09T10:00:00.000Z');
    const seq: Array<boolean | 'err'> = [false, true, true, 'err', true, false, true];
    let i = 0;
    const writer = startFreezeStateWriter({
      readGate: async () => {
        const v = seq[i++]!;
        if (v === 'err') throw new Error('x');
        return { freeze: v };
      },
      write: async (content) => {
        writes.push(content);
      },
      now: () => new Date(t),
      intervalMs: 0
    });
    for (let n = 0; n < seq.length; n += 1) {
      t += 1_000;
      await writer.tick();
    }
    writer.stop();
    expect(writes).toEqual([
      'off',
      'on 2026-12-09T10:00:02.000Z',
      'on 2026-12-09T10:00:02.000Z',
      'unknown',
      'on 2026-12-09T10:00:05.000Z',
      'off',
      'on 2026-12-09T10:00:07.000Z'
    ]);
  });
});
