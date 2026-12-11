import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import type { LogQuery } from '../../../../packages/contracts/src/opsLogs.js';
import type { OpsPrincipalRef } from '../../../../packages/contracts/src/opsPrincipal.js';
import {
  createReaderServer,
  createSourceReader,
  querySourceLogs,
  ReaderError,
  type ReaderLimits
} from './reader.js';
import type { SourceSpec } from './sourceManifest.js';

const directories: string[] = [];
afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

const uid = process.getuid?.() ?? 0;
const alice: OpsPrincipalRef = {
  kind: 'platform_staff',
  authUid: 'alice',
  sessionRef: 'a'.repeat(64)
};
const bob: OpsPrincipalRef = { kind: 'platform_staff', authUid: 'bob', sessionRef: 'b'.repeat(64) };
const T0 = '2026-12-01T10:00:00.000Z';
const T1 = '2026-12-01T11:00:00.000Z';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ops-reader-'));
  directories.push(root);
  const logs = join(root, 'logs');
  mkdirSync(logs);
  const file = (
    id: string,
    extra: Partial<Extract<SourceSpec, { kind: 'file' }>> = {}
  ): SourceSpec => ({
    id,
    mode: 'redacted',
    kind: 'file',
    path: join(logs, `${id}.log`),
    rotationDir: logs,
    rotationPrefix: `${id}.log.`,
    ownerUid: uid,
    ...extra
  });
  return { root, logs, file };
}

const query = (patch: Partial<LogQuery> = {}): LogQuery => ({
  sourceIds: ['app'],
  from: T0,
  to: T1,
  layer: 'source',
  ...patch
});

const line = (minute: number, text: string) =>
  `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z ${text}\n`;

function openFds(): number {
  return readdirSync('/proc/self/fd').length;
}

describe('createSourceReader', () => {
  it('returns bounded, redacted records inside the window and filters by term/requestId', async () => {
    const f = fixture();
    writeFileSync(
      join(f.logs, 'app.log'),
      line(1, 'info boot ok') +
        line(2, 'error login failed password=hunter2 REQ_abc123') +
        '2026-12-01T09:00:00.000Z info too old\n' +
        '2026-12-01T12:00:00.000Z info too new\n'
    );
    const reader = createSourceReader({ sources: [f.file('app')] });

    const all = await reader.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(all.records.map((r) => r.message)).toEqual([
      '2026-12-01T10:01:00.000Z info boot ok',
      '2026-12-01T10:02:00.000Z error login failed password=[REDACTED] REQ_abc123'
    ]);
    expect(all.records[1]).toMatchObject({
      severity: 'error',
      requestId: 'REQ_abc123',
      sourceId: 'app',
      self: false
    });
    expect(all.partial).toBe(false);
    expect(JSON.stringify(all)).not.toContain('hunter2');

    const byTerm = await reader.query({
      query: query({ term: 'LOGIN' }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(byTerm.records).toHaveLength(1);
    const byRequest = await reader.query({
      query: query({ requestId: 'REQ_abc123' }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(byRequest.records).toHaveLength(1);
  });

  it('rejects wildcard, unknown, too many sources, oversized windows and limits', async () => {
    const f = fixture();
    const reader = createSourceReader({ sources: [f.file('app')] });
    const run = (patch: Partial<LogQuery>) =>
      reader.query({ query: query(patch), principal: alice, signal: new AbortController().signal });

    for (const patch of [
      { sourceIds: ['*'] },
      { sourceIds: ['../etc/passwd'] },
      { sourceIds: [] },
      { sourceIds: Array.from({ length: 9 }, (_, i) => `s${i}`) },
      { from: T0, to: '2026-12-02T10:00:01.000Z' },
      { from: T1, to: T0 },
      { limit: 5001 },
      { layer: 'indexed' as const },
      { issueId: 'ISS_1' }
    ]) {
      await expect(run(patch), JSON.stringify(patch)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('noMatchGzipStopsOnScannedBytes', async () => {
    const f = fixture();
    const filler = `2026-12-01T10:30:00.000Z info ${'x'.repeat(200)}\n`;
    writeFileSync(join(f.logs, 'app.log.1.gz'), gzipSync(Buffer.from(filler.repeat(40_000))));
    const limits: Partial<ReaderLimits> = { maxScanBytes: 1_000_000 };
    const reader = createSourceReader({ sources: [f.file('app')], limits });

    const page = await reader.query({
      query: query({ term: 'does-not-match' }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(page.partial).toBe(true);
    expect(page.reason).toBe('limit');
    expect(page.records).toHaveLength(0);
    expect(reader.stats.lastScannedBytes).toBeGreaterThan(0);
    expect(reader.stats.lastScannedBytes).toBeLessThanOrEqual(1_000_000 + 65_536);
  });

  it('thirdQueryReturns429 (2 global, 1 per admin) and releases slots afterwards', async () => {
    const f = fixture();
    writeFileSync(join(f.logs, 'app.log'), line(1, 'info a'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reader = createSourceReader({ sources: [f.file('app')], onFileOpened: () => gate });
    const run = (principal: OpsPrincipalRef) =>
      reader.query({ query: query(), principal, signal: new AbortController().signal });

    const first = run(alice);
    const second = run(bob);
    await expect(run(alice)).rejects.toMatchObject({ code: 'READER_BUSY', status: 429 });
    await expect(run({ ...alice, authUid: 'carol' })).rejects.toMatchObject({ status: 429 });
    release();
    await Promise.all([first, second]);
    await expect(run(alice)).resolves.toMatchObject({ partial: false });
  });

  it('authSourceOnlyReturnsCounters: no raw auth line, address or user leaves the reader', async () => {
    const f = fixture();
    writeFileSync(
      join(f.logs, 'auth.log'),
      line(1, 'sshd: Failed password for root from 203.0.113.9 port 22') +
        line(2, 'sshd: Accepted publickey for deploy from 198.51.100.4')
    );
    const reader = createSourceReader({ sources: [f.file('auth', { mode: 'auth_counts' })] });

    const page = await reader.query({
      query: query({ sourceIds: ['auth'], term: 'root' }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(page.records).toHaveLength(1);
    expect(page.records[0].message).toMatch(/^auth lines in window: 2$/u);
    const serialized = JSON.stringify(page);
    for (const secret of ['203.0.113.9', '198.51.100.4', 'root', 'deploy', 'publickey']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('never follows a symlinked live path or rotated name (owner matches, only O_NOFOLLOW protects)', async () => {
    const f = fixture();
    const secret = join(f.root, 'secret.txt');
    writeFileSync(secret, line(1, 'info TOP-SECRET-CONTENT'));
    symlinkSync(secret, join(f.logs, 'app.log'));
    symlinkSync(secret, join(f.logs, 'app.log.9'));
    const reader = createSourceReader({ sources: [f.file('app')] });

    const page = await reader.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(JSON.stringify(page)).not.toContain('TOP-SECRET-CONTENT');
    expect(page.records).toHaveLength(0);
    expect(page.partial).toBe(true);
    expect(page.reason).toBe('source-unavailable');
  });

  it('skips files owned by anyone but the manifest owner', async () => {
    const f = fixture();
    writeFileSync(join(f.logs, 'app.log'), line(2, 'info foreign-owned'));
    const reader = createSourceReader({ sources: [f.file('app', { ownerUid: uid + 1 })] });

    const page = await reader.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(JSON.stringify(page)).not.toContain('foreign-owned');
    expect(page).toMatchObject({ partial: true, reason: 'source-unavailable' });
  });

  it('opens at most 20 files and stops at the record and output caps', async () => {
    const f = fixture();
    for (let index = 0; index < 25; index += 1) {
      const path = join(f.logs, `app.log.${index}`);
      writeFileSync(path, line(index, `info file ${index}`));
      utimesSync(
        path,
        new Date(Date.parse(T0) + index * 1000),
        new Date(Date.parse(T0) + index * 1000)
      );
    }
    const opened: string[] = [];
    const reader = createSourceReader({
      sources: [f.file('app')],
      onFileOpened: async (path) => void opened.push(path)
    });
    const page = await reader.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(opened.length).toBeLessThanOrEqual(20);
    expect(page.partial).toBe(true);

    const capped = createSourceReader({
      sources: [f.file('app')],
      limits: { maxRecords: 3, maxOutputBytes: 100_000 }
    });
    const few = await capped.query({
      query: query({ limit: 3 }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(few.records).toHaveLength(3);
    expect(few.reason).toBe('limit');

    const tiny = createSourceReader({ sources: [f.file('app')], limits: { maxOutputBytes: 600 } });
    const small = await tiny.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(JSON.stringify(small.records).length).toBeLessThanOrEqual(600);
    expect(small.reason).toBe('limit');
  });

  it('closes file descriptors when the caller cancels and returns a partial timeout at the deadline', async () => {
    const f = fixture();
    writeFileSync(join(f.logs, 'app.log'), line(1, 'info a'));
    const baseline = openFds();
    const controller = new AbortController();
    const reader = createSourceReader({
      sources: [f.file('app')],
      onFileOpened: () => new Promise<void>((resolve) => setTimeout(resolve, 200))
    });
    const pending = reader.query({ query: query(), principal: alice, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(openFds()).toBeLessThanOrEqual(baseline);

    const slow = createSourceReader({
      sources: [f.file('app')],
      limits: { deadlineMs: 50 },
      onFileOpened: () => new Promise<void>((resolve) => setTimeout(resolve, 250))
    });
    const page = await slow.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(page).toMatchObject({ partial: true, reason: 'timeout' });
    expect(openFds()).toBeLessThanOrEqual(baseline);
  });
});

describe('createSourceReader review r1 (OM-24 F1-F4)', () => {
  it('F1: caps opened files per query across all sources, not per source', async () => {
    const f = fixture();
    const ids = ['a', 'b', 'c'];
    for (const id of ids) {
      for (let index = 0; index < 25; index += 1) {
        const path = join(f.logs, `${id}.log.${index}`);
        writeFileSync(path, line(index, `info ${id} ${index}`));
        const at = new Date(Date.parse(T0) + index * 1000);
        utimesSync(path, at, at);
      }
    }
    const opened: string[] = [];
    const reader = createSourceReader({
      sources: ids.map((id) => f.file(id)),
      onFileOpened: async (path) => void opened.push(path)
    });
    const page = await reader.query({
      query: query({ sourceIds: ids }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(opened.length).toBeLessThanOrEqual(20);
    expect(page.partial).toBe(true);
    expect(page.reason).toBe('limit');
  });

  it('F2: output cap counts UTF-8 bytes, not UTF-16 code units', async () => {
    const f = fixture();
    const text = 'ệ'.repeat(3500);
    let body = '';
    for (let index = 0; index < 700; index += 1) body += line(1, `info ${text}`);
    writeFileSync(join(f.logs, 'app.log'), body);
    const reader = createSourceReader({ sources: [f.file('app')] });
    const page = await reader.query({
      query: query({ limit: 5000 }),
      principal: alice,
      signal: new AbortController().signal
    });
    expect(page.records.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page.records), 'utf8')).toBeLessThanOrEqual(
      2 * 1024 * 1024
    );
    expect(page.reason).toBe('limit');
  });

  it('F3: requestId from JSON must match the strict REQ_ format and never carries PII', async () => {
    const f = fixture();
    const at = '2026-12-01T10:01:00.000Z';
    writeFileSync(
      join(f.logs, 'app.log'),
      `${JSON.stringify({ at, level: 'info', request_id: 'user@example.com-0912345678', msg: 'x' })}\n` +
        `${JSON.stringify({ at, level: 'info', request_id: 'REQ_ok-1', msg: 'y' })}\n`
    );
    const reader = createSourceReader({ sources: [f.file('app')] });
    const page = await reader.query({
      query: query(),
      principal: alice,
      signal: new AbortController().signal
    });
    const ids = page.records.map((r) => r.requestId);
    expect(ids).toContain('REQ_ok-1');
    expect(ids.filter((id) => id !== undefined && id !== 'REQ_ok-1')).toEqual([]);
    expect(page.records.some((r) => r.requestId?.includes('@'))).toBe(false);
  });

  it('F4: second query of the same admin gets 429 while the global budget still has room', async () => {
    const f = fixture();
    writeFileSync(join(f.logs, 'app.log'), line(1, 'info a'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reader = createSourceReader({ sources: [f.file('app')], onFileOpened: () => gate });
    const run = (principal: OpsPrincipalRef) =>
      reader.query({ query: query(), principal, signal: new AbortController().signal });

    const first = run(alice);
    await expect(run(alice)).rejects.toMatchObject({ code: 'READER_BUSY', status: 429 });
    const second = run(bob); // global slot is free, bob is not blocked by alice
    release();
    await expect(first).resolves.toMatchObject({ partial: false });
    await expect(second).resolves.toMatchObject({ partial: false });
  });
});

describe('reader socket (frame v1)', () => {
  it('serves a query, answers errors with status, creates the socket 0660 and propagates cancel on peer close', async () => {
    const f = fixture();
    writeFileSync(join(f.logs, 'app.log'), line(1, 'info hello'));
    const socketPath = join(f.root, 'reader.sock');
    let gated = false;
    let seenSignal: AbortSignal | undefined;
    const reader = createSourceReader({
      sources: [f.file('app')],
      onFileOpened: async () => {
        if (!gated) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 300));
      }
    });
    const server = await createReaderServer({
      reader: {
        ...reader,
        query: (input) => {
          seenSignal = input.signal;
          return reader.query(input);
        }
      },
      socketPath
    });
    try {
      expect(statSync(socketPath).mode & 0o777).toBe(0o660);
      const page = await querySourceLogs(
        { query: query(), principal: alice, signal: new AbortController().signal },
        { socketPath }
      );
      expect(page.records.map((r) => r.message)).toEqual(['2026-12-01T10:01:00.000Z info hello']);

      await expect(
        querySourceLogs(
          {
            query: query({ sourceIds: ['*'] }),
            principal: alice,
            signal: new AbortController().signal
          },
          { socketPath }
        )
      ).rejects.toMatchObject({ status: 400 });

      gated = true;
      const baseline = openFds();
      const controller = new AbortController();
      const pending = querySourceLogs(
        { query: query(), principal: alice, signal: controller.signal },
        { socketPath }
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(ReaderError);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(seenSignal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(openFds()).toBeLessThanOrEqual(baseline);
    } finally {
      await server.close();
    }
  });
});
