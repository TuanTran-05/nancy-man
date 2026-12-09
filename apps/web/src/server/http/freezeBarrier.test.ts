import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createFreezeStateFileReader, createLinkWriteBarrier, type FreezeStateSnapshot } from './freezeBarrier.js';

const off: FreezeStateSnapshot = { state: 'off', since: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('createLinkWriteBarrier', () => {
  it('runs the write when off and leaves nothing in flight afterwards', async () => {
    const barrier = createLinkWriteBarrier({ readState: async () => off });
    expect(await barrier.run(() => 'written')).toBe('written');
    expect((await barrier.drainSnapshot()).inflight).toBe(0);
  });

  it.each([
    ['on', { state: 'on', since: '2026-12-09T10:00:00.000Z' } as FreezeStateSnapshot],
    ['unknown', { state: 'unknown', since: null } as FreezeStateSnapshot]
  ])('state %s => frozen, work not run, inflight released', async (_name, snapshot) => {
    let ran = false;
    const barrier = createLinkWriteBarrier({ readState: async () => snapshot });
    expect(await barrier.run(() => (ran = true))).toBe('frozen');
    expect(ran).toBe(false);
    expect((await barrier.drainSnapshot()).inflight).toBe(0);
  });

  it('handler paused after incrementing inflight, freeze turned on: drain does not report drained until the handler finishes its write', async () => {
    const gate = deferred<FreezeStateSnapshot>();
    let reads = 0;
    const barrier = createLinkWriteBarrier({
      readState: async () => {
        reads += 1;
        if (reads === 1) return gate.promise; // handler's read, paused
        return { state: 'on', since: '2026-12-09T10:00:05.000Z' }; // drain's fresh read: freeze is on now
      }
    });
    const handler = barrier.run(() => 'wrote');
    await new Promise((r) => setTimeout(r, 0));
    const during = await barrier.drainSnapshot();
    expect(during).toEqual({ state: 'on', since: '2026-12-09T10:00:05.000Z', inflight: 1 });
    gate.resolve(off); // the handler had read "off" before the flip
    expect(await handler).toBe('wrote');
    expect((await barrier.drainSnapshot()).inflight).toBe(0);
  });

  it('a handler starting after ops-web observed on does not write', async () => {
    const barrier = createLinkWriteBarrier({ readState: async () => ({ state: 'on', since: '2026-12-09T10:00:00.000Z' }) });
    await barrier.drainSnapshot();
    let ran = false;
    expect(await barrier.run(() => (ran = true))).toBe('frozen');
    expect(ran).toBe(false);
  });

  it('a throwing write still releases inflight', async () => {
    const barrier = createLinkWriteBarrier({ readState: async () => off });
    await expect(
      barrier.run(() => {
        throw new Error('sqlite busy');
      })
    ).rejects.toThrow('sqlite busy');
    expect((await barrier.drainSnapshot()).inflight).toBe(0);
  });
});

describe('createFreezeStateFileReader', () => {
  function fileWith(content: string | null, ageMs = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'freeze-state-'));
    const path = join(dir, 'freeze-state');
    if (content !== null) {
      writeFileSync(path, `${content}\n`);
      const t = new Date(Date.now() - ageMs);
      utimesSync(path, t, t);
    }
    return path;
  }

  it('parses off, on <since>, unknown', async () => {
    expect(await createFreezeStateFileReader({ path: fileWith('off') })()).toEqual(off);
    expect(await createFreezeStateFileReader({ path: fileWith('on 2026-12-09T10:00:00.000Z') })()).toEqual({
      state: 'on',
      since: '2026-12-09T10:00:00.000Z'
    });
    expect(await createFreezeStateFileReader({ path: fileWith('unknown') })()).toEqual({ state: 'unknown', since: null });
  });

  it('missing, malformed or older than 5 s => unknown (frozen)', async () => {
    expect(await createFreezeStateFileReader({ path: fileWith(null) })()).toEqual({ state: 'unknown', since: null });
    expect(await createFreezeStateFileReader({ path: fileWith('garbage') })()).toEqual({ state: 'unknown', since: null });
    expect(await createFreezeStateFileReader({ path: fileWith('off', 6_000) })()).toEqual({ state: 'unknown', since: null });
    expect(await createFreezeStateFileReader({ path: fileWith('on not-a-date') })()).toEqual({ state: 'unknown', since: null });
  });
});
