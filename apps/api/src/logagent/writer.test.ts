import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  LogBatchAck,
  LogCursor,
  LogSegment
} from '../../../../packages/contracts/src/opsLogs.js';
import { readLogQuota } from '../modules/logs/logQuota.js';
import { createLogBatchAcceptor, LOG_WRITER_KEY_ID } from '../modules/logs/logBatchRoutes.js';
import { LogBatchRejection } from '../modules/logs/postgresLogBatchRepository.js';
import { loadLogSourceAllowlist } from '../runtime/logBatchWiring.js';
import { verifyServerIngestRequest, InMemoryNonceStore } from '../modules/ingest/hmac.js';
import {
  createFileCursorStore,
  createFileSpool,
  createHttpTransport,
  createJournalctlReader,
  createMemoryCursorStore,
  createMemorySpool,
  LogTransportError,
  readLogSegment,
  readWriterConfig,
  runLogWriter,
  type JournalEntry,
  type JournalReader,
  type SpoolStore,
  type WriterStatus
} from './writer.js';
import { loadSourceManifest, SourceManifestError, type SourceSpec } from './sourceManifest.js';
import { redactLogMessage } from './redact.js';

const directories: string[] = [];
function tmp(): string {
  const directory = mkdtempSync(join(tmpdir(), 'ops-logagent-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const NOW = new Date('2026-12-01T10:00:00.000Z');
const signal = new AbortController().signal;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function fileSource(directory: string, overrides: Partial<SourceSpec> = {}): SourceSpec {
  return {
    id: 'nginx-error',
    mode: 'redacted',
    kind: 'file',
    path: join(directory, 'error.log'),
    rotationDir: directory,
    rotationPrefix: 'error.log.',
    ownerUid: process.getuid!(),
    ...overrides
  } as SourceSpec;
}
function journalSource(overrides: Partial<SourceSpec> = {}): SourceSpec {
  return {
    id: 'host-journal',
    mode: 'redacted',
    kind: 'journal',
    units: ['nginx.service'],
    includeKernel: false,
    ...overrides
  } as SourceSpec;
}
const deps = { now: () => NOW };

describe('source manifest', () => {
  const valid = JSON.stringify({
    sources: [
      {
        id: 'nginx-error',
        mode: 'redacted',
        kind: 'file',
        path: '/var/log/nginx/error.log',
        rotationDir: '/var/log/nginx',
        rotationPrefix: 'error.log.',
        ownerUid: 0
      },
      {
        id: 'host',
        mode: 'auth_counts',
        kind: 'journal',
        units: ['ssh.service'],
        includeKernel: true
      }
    ]
  });
  const rootFile = { uid: 0, mode: 0o100644, isFile: true };

  it('loads a root-owned manifest', () => {
    const sources = loadSourceManifest('/m.json', { stat: () => rootFile, read: () => valid });
    expect(sources.map((s) => s.id)).toEqual(['nginx-error', 'host']);
  });

  it.each([
    ['not root-owned', { ...rootFile, uid: 1000 }, valid, 'SOURCE_MANIFEST_NOT_ROOT_OWNED'],
    ['group-writable', { ...rootFile, mode: 0o100664 }, valid, 'SOURCE_MANIFEST_WRITABLE'],
    ['world-writable', { ...rootFile, mode: 0o100666 }, valid, 'SOURCE_MANIFEST_WRITABLE'],
    ['not a regular file', { ...rootFile, isFile: false }, valid, 'SOURCE_MANIFEST_NOT_A_FILE'],
    ['not JSON', rootFile, '{nope', 'SOURCE_MANIFEST_INVALID'],
    [
      'unknown key',
      rootFile,
      valid.replace('"ownerUid":0', '"ownerUid":0,"x":1'),
      'SOURCE_MANIFEST_INVALID'
    ],
    [
      'relative path',
      rootFile,
      valid.replace('/var/log/nginx/error.log', 'error.log'),
      'SOURCE_MANIFEST_INVALID'
    ],
    [
      'dot-dot path',
      rootFile,
      valid.replace('/var/log/nginx/error.log', '/var/log/../etc/shadow'),
      'SOURCE_MANIFEST_INVALID'
    ],
    [
      'duplicate id',
      rootFile,
      valid.replace('"id":"host"', '"id":"nginx-error"'),
      'SOURCE_MANIFEST_DUPLICATE_ID'
    ],
    ['bad unit', rootFile, valid.replace('ssh.service', 'ssh; rm -rf'), 'SOURCE_MANIFEST_INVALID']
  ])('rejects %s', (_name, stat, content, code) => {
    expect(() => loadSourceManifest('/m.json', { stat: () => stat, read: () => content })).toThrow(
      expect.objectContaining({ code }) as unknown as SourceManifestError
    );
  });

  it('the shipped deploy manifest is valid, covers U7 sources and has no raw SSH/sudo source', () => {
    const path = new URL('../../../../deploy/ops/logagent/sources.json', import.meta.url);
    const sources = loadSourceManifest(path.pathname, {
      stat: () => rootFile
    });
    const ids = sources.map((s) => s.id);
    expect(ids).toEqual(
      expect.arrayContaining(['nginx-access', 'nginx-error', 'host-journal', 'auth-counts'])
    );
    const auth = sources.filter(
      (s) => s.kind === 'journal' && s.units.some((u) => /ssh|sudo/u.test(u))
    );
    expect(auth.length).toBeGreaterThan(0);
    for (const source of auth) expect(source.mode).toBe('auth_counts');
  });
});

describe('readLogSegment: file sources', () => {
  it('starts at offset 0 without a cursor and returns file cursors (device/inode/byteOffset/generation)', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'one\ntwo\n');
    const segment = await readLogSegment({ source: fileSource(dir), cursor: null, signal, deps });
    expect(segment!.records.map((r) => r.message)).toEqual(['one', 'two']);
    expect(segment!.from).toMatchObject({ kind: 'file', byteOffset: '0', generation: 0 });
    expect(segment!.to).toMatchObject({ kind: 'file', byteOffset: '8', generation: 0 });
    const stat = statSync(join(dir, 'error.log'), { bigint: true });
    expect(segment!.to).toMatchObject({ device: String(stat.dev), inode: String(stat.ino) });
    expect(segment!.sourceId).toBe('nginx-error');
    expect(segment!.segmentId).toMatch(/^[0-9a-f]{64}$/u);
    expect(new Set(segment!.records.map((r) => r.id)).size).toBe(2);
  });

  it('returns null when there is nothing new', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'one\n');
    const first = await readLogSegment({ source: fileSource(dir), cursor: null, signal, deps });
    expect(
      await readLogSegment({ source: fileSource(dir), cursor: first!.to, signal, deps })
    ).toBeNull();
    expect(
      await readLogSegment({ source: fileSource(tmp()), cursor: null, signal, deps })
    ).toBeNull();
  });

  it('partialLineAndCopytruncatePreserveOffsets: a partial line is not consumed; copytruncate bumps the generation with an unknown-count gap', async () => {
    const dir = tmp();
    const file = join(dir, 'error.log');
    writeFileSync(file, 'complete\npartial-no-newline');
    const source = fileSource(dir);
    const first = await readLogSegment({ source, cursor: null, signal, deps });
    expect(first!.records.map((r) => r.message)).toEqual(['complete']);
    expect(first!.to).toMatchObject({ byteOffset: '9' }); // right after "complete\n"
    expect(await readLogSegment({ source, cursor: first!.to, signal, deps })).toBeNull();

    appendFileSync(file, ' now-finished\n');
    const second = await readLogSegment({ source, cursor: first!.to, signal, deps });
    expect(second!.records.map((r) => r.message)).toEqual(['partial-no-newline now-finished']);
    expect(second!.from).toEqual(first!.to);

    // copytruncate: same inode, file shrinks below our offset
    truncateSync(file, 0);
    writeFileSync(file, 'after-truncate\n');
    const third = await readLogSegment({ source, cursor: second!.to, signal, deps });
    expect(third!.records.map((r) => r.message)).toEqual(['after-truncate']);
    expect(third!.to).toMatchObject({ generation: 1, byteOffset: '15' });
    expect(third!.gap).toMatchObject({
      sourceId: 'nginx-error',
      reason: 'source-rotated',
      count: null
    });
    expect(third!.gap!.from).toEqual(second!.to);
    expect(third!.gap!.to).toMatchObject({ generation: 1, byteOffset: '0' });
    // generation is part of the id: the same offset in the new generation does not collide
    expect(third!.records[0]!.id).not.toBe(second!.records[0]!.id);
  });

  it('resumes a rotated file that is still on disk, then continues with the new file, without a gap', async () => {
    const dir = tmp();
    const file = join(dir, 'error.log');
    writeFileSync(file, 'a\nb\n');
    const source = fileSource(dir);
    const first = await readLogSegment({ source, cursor: null, signal, deps });
    appendFileSync(file, 'c-before-rotate\n');
    renameSync(file, join(dir, 'error.log.1'));
    writeFileSync(file, 'd-after-rotate\n');
    const next = await readLogSegment({ source, cursor: first!.to, signal, deps });
    expect(next!.records.map((r) => r.message)).toEqual(['c-before-rotate', 'd-after-rotate']);
    expect(next!.gap).toBeUndefined();
    expect(next!.to).toMatchObject({ generation: 1, byteOffset: '15' });
  });

  it('records an unknown-count source-rotated gap when the rotated file is gone', async () => {
    const dir = tmp();
    const file = join(dir, 'error.log');
    writeFileSync(file, 'a\n');
    const source = fileSource(dir);
    const first = await readLogSegment({ source, cursor: null, signal, deps });
    writeFileSync(join(dir, 'new.log'), 'fresh\n'); // new inode while the old one still exists
    rmSync(file);
    renameSync(join(dir, 'new.log'), file);
    const next = await readLogSegment({ source, cursor: first!.to, signal, deps });
    expect(next!.records.map((r) => r.message)).toEqual(['fresh']);
    expect(next!.gap).toMatchObject({ reason: 'source-rotated', count: null });
  });

  it('caps one segment at 256 records and at the byte budget, and the next read continues exactly', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'error.log'),
      Array.from({ length: 300 }, (_, i) => `line ${i}\n`).join('')
    );
    const source = fileSource(dir);
    const first = await readLogSegment({ source, cursor: null, signal, deps });
    expect(first!.records).toHaveLength(256);
    const second = await readLogSegment({ source, cursor: first!.to, signal, deps });
    expect(second!.records.map((r) => r.message)).toEqual(
      Array.from({ length: 44 }, (_, i) => `line ${256 + i}`)
    );
    const small = await readLogSegment({
      source,
      cursor: null,
      signal,
      deps: { ...deps, maxSegmentBytes: 2000 }
    });
    expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThanOrEqual(2000);
    expect(small!.records.length).toBeGreaterThan(0);
    expect(small!.records.length).toBeLessThan(256);
  });

  it('joins indented continuation lines (bounded) into one record', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'error.log'),
      [
        'ERROR boom',
        '    at a()',
        '    at b()',
        'INFO next',
        ...Array.from({ length: 80 }, () => '\tmore')
      ].join('\n') + '\n'
    );
    const segment = await readLogSegment({ source: fileSource(dir), cursor: null, signal, deps });
    expect(segment!.records[0]!.message).toBe('ERROR boom\n    at a()\n    at b()');
    expect(segment!.records[1]!.message.split('\n').length).toBeLessThanOrEqual(51);
  });

  it('truncates a 64 KiB+ line and replaces binary lines with a marker (never raw bytes)', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'error.log'),
      Buffer.concat([
        Buffer.from(`${'x'.repeat(70_000)}\n`),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x1a, 0x0b, 0xff, 0xfe, 0x00, 0x01, 0x0a]),
        Buffer.from('plain\n')
      ])
    );
    const segment = await readLogSegment({ source: fileSource(dir), cursor: null, signal, deps });
    const [long, binary, plain] = segment!.records;
    expect(long!.message.length).toBeLessThanOrEqual(8192);
    expect(long!.message.endsWith('[truncated]')).toBe(true);
    expect(binary!.message).toMatch(/^\[binary data omitted/u);
    expect(plain!.message).toBe('plain');
    // the cursor consumed the entire long line
    expect(segment!.to).toMatchObject({ byteOffset: String(70_001 + 13 + 6) });
  });

  it('derives severity, request id, timestamp and self from the line, with safe defaults', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'error.log'),
      [
        '2026-12-01T09:59:58.000Z CRITICAL disk gone',
        '{"at":"2026-12-01T09:59:59.000Z","status":502,"request_id":"REQ_abc123","route_template":"/x"}',
        'something REQ_zzz9 happened'
      ].join('\n') + '\n'
    );
    const [a, b, c] = (await readLogSegment({
      source: fileSource(dir),
      cursor: null,
      signal,
      deps
    }))!.records;
    expect(a).toMatchObject({
      severity: 'critical',
      occurredAt: '2026-12-01T09:59:58.000Z',
      self: false
    });
    expect(b).toMatchObject({
      severity: 'error',
      occurredAt: '2026-12-01T09:59:59.000Z',
      requestId: 'REQ_abc123'
    });
    expect(c).toMatchObject({
      severity: 'info',
      occurredAt: NOW.toISOString(),
      requestId: 'REQ_zzz9'
    });
  });

  it('redactsBeforeSpool: secrets and PII-like fixtures are masked in every field of the segment', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'error.log'),
      [
        'login password=FAKE-hunter2 ok',
        'Authorization: Bearer FAKE.jwt.value',
        '{"token":"FAKE-tok-123","msg":"x"}',
        '-----BEGIN PRIVATE KEY-----\nFAKEKEYBODY\n-----END PRIVATE KEY-----',
        'connect postgres://user:FAKEpw@db/x'
      ].join('\n') + '\n'
    );
    const segment = await readLogSegment({ source: fileSource(dir), cursor: null, signal, deps });
    const serialized = JSON.stringify(segment);
    for (const secret of [
      'FAKE-hunter2',
      'FAKE.jwt.value',
      'FAKE-tok-123',
      'FAKEKEYBODY',
      'FAKEpw'
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[REDACTED]');
  });

  it('F1: receipt/result tokens, SQL bind values and PII never reach the spool, using the policy each shipped source really has', async () => {
    const manifest = loadSourceManifest(
      new URL('../../../../deploy/ops/logagent/sources.json', import.meta.url).pathname,
      { stat: () => ({ uid: 0, mode: 0o100644, isFile: true }) }
    );
    expect(manifest.every((source) => source.redaction === 'strict')).toBe(true);
    const leaks = [
      'RCPTTOKEN111',
      'RCPTTOKEN222',
      'RESTOKEN333',
      'RCPTTOKEN444',
      'SECRETBIND',
      '0912345678',
      'SECRETLIT',
      'victim@example.com',
      'Nguyen Van A',
      '0987 654 321',
      'tok4Bare99xyz'
    ];
    const lines = [
      '203.0.113.9 - - "GET /receipt/RCPTTOKEN111 HTTP/1.1" 200 512',
      '203.0.113.9 - - "GET /api/v1/receipt-public/RCPTTOKEN222/docx HTTP/1.1" 200 9',
      '203.0.113.9 - - "GET /result/RESTOKEN333?x=1 HTTP/1.1" 404 0',
      '2026/12/01 10:00:00 [error] open() failed (2: No such file) "/var/www/receipt/RCPTTOKEN444", request: "GET /receipt/RCPTTOKEN444 HTTP/1.1"',
      "DETAIL:  parameters: $1 = 'SECRETBIND', $2 = '0912345678'",
      "STATEMENT:  INSERT INTO t(a) VALUES ('SECRETLIT')",
      'DETAIL:  Key (email)=(victim@example.com) already exists.',
      'GET /lookup?name=Nguyen Van A&phone=0987 654 321 HTTP/1.1',
      'retry with token tok4Bare99xyz now'
    ];
    for (const source of manifest) {
      const dir = tmp();
      writeFileSync(join(dir, 'error.log'), `${lines.join('\n')}\n`);
      const segment = await readLogSegment({
        source: fileSource(dir, { redaction: source.redaction }),
        cursor: null,
        signal,
        deps
      });
      const serialized = JSON.stringify(segment);
      for (const leak of leaks) expect(serialized, `${source.id}: ${leak}`).not.toContain(leak);
    }
    // ordinary diagnostics stay readable
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'upstream timed out (110) while reading response\n');
    const plain = await readLogSegment({
      source: fileSource(dir, { redaction: 'strict' }),
      cursor: null,
      signal,
      deps
    });
    expect(plain!.records[0]!.message).toBe('upstream timed out (110) while reading response');
  });

  it('keeps a multi-line private-key block in one record, and waits for its END line instead of shipping half of it', async () => {
    const dir = tmp();
    const file = join(dir, 'error.log');
    writeFileSync(file, 'before\n-----BEGIN RSA PRIVATE KEY-----\nFAKEBODYONE\nFAKEBODYTWO\n');
    const source = fileSource(dir);
    const first = await readLogSegment({ source, cursor: null, signal, deps });
    expect(first!.records.map((r) => r.message)).toEqual(['before']); // key block not finished: not consumed
    appendFileSync(file, '-----END RSA PRIVATE KEY-----\nafter\n');
    const second = await readLogSegment({ source, cursor: first!.to, signal, deps });
    expect(second!.records.map((r) => r.message)).toEqual(['[REDACTED]', 'after']);
    expect(JSON.stringify([first, second])).not.toContain('FAKEBODY');
  });

  it('strict redaction policy also masks e-mail addresses', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'user a.b@example.com failed\n');
    const segment = await readLogSegment({
      source: fileSource(dir, { redaction: 'strict' }),
      cursor: null,
      signal,
      deps
    });
    expect(segment!.records[0]!.message).not.toContain('a.b@example.com');
  });

  it('redaction stays fast on a hostile 64 KiB line', () => {
    const started = Date.now();
    for (const hostile of [
      'token'.repeat(13_000),
      `${'-----BEGIN PRIVATE KEY-----'.repeat(2400)}`,
      'k="'.repeat(21_000),
      'token '.repeat(10_000),
      '/receipt/'.repeat(7_000),
      'name='.repeat(12_000),
      '0'.repeat(65_000),
      '0 '.repeat(30_000),
      'Key ('.repeat(12_000),
      'STATEMENT:'.repeat(6_000),
      'parameters: $1 ='.repeat(4_000)
    ]) {
      redactLogMessage(hostile, 'strict');
    }
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('auth_counts on a file source emits only per-minute class counts, never raw lines, users or IPs', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'error.log'),
      [
        '2026-12-01T09:58:01.000Z sshd[1]: Failed password for invalid user admin from 203.0.113.9 port 22 ssh2',
        '2026-12-01T09:58:20.000Z sshd[1]: Failed password for root from 203.0.113.10 port 22 ssh2',
        '2026-12-01T09:58:40.000Z sshd[1]: Accepted publickey for deploy from 198.51.100.7 port 22 ssh2',
        '2026-12-01T09:59:05.000Z sudo: deploy : TTY=pts/0 ; PWD=/root ; USER=root ; COMMAND=/usr/bin/cat /etc/shadow'
      ].join('\n') + '\n'
    );
    const segment = await readLogSegment({
      source: fileSource(dir, { mode: 'auth_counts' }),
      cursor: null,
      signal,
      deps
    });
    const serialized = JSON.stringify(segment!.records);
    for (const leak of [
      '203.0.113',
      '198.51.100',
      'admin',
      'root',
      'deploy',
      'shadow',
      'COMMAND'
    ]) {
      expect(serialized).not.toContain(leak);
    }
    const messages = segment!.records.map((r) => r.message).sort();
    expect(messages).toEqual([
      'auth-count class=ssh-accepted count=1',
      'auth-count class=ssh-failed count=2',
      'auth-count class=sudo-command count=1'
    ]);
    expect(
      segment!.records.every((r) => /^2026-12-01T09:5[89]:00\.000Z$/u.test(r.occurredAt))
    ).toBe(true);
    expect(segment!.to).toMatchObject({
      byteOffset: String(statSync(join(dir, 'error.log')).size)
    });
  });
});

describe('readLogSegment: journal sources', () => {
  const entry = (n: number, overrides: Partial<JournalEntry> = {}): JournalEntry => ({
    cursor: `s=boot;i=${n}`,
    bootId: 'b'.repeat(32),
    realtimeUs: String(Date.parse('2026-12-01T09:59:00.000Z') * 1000 + n * 1000),
    unit: 'nginx.service',
    priority: 6,
    message: `entry ${n}`,
    ...overrides
  });
  function journal(
    entries: JournalEntry[],
    options: { found?: (cursor: string | null) => boolean } = {}
  ): JournalReader & { calls: Array<string | null> } {
    const calls: Array<string | null> = [];
    return {
      calls,
      read: async ({ cursor, limit }) => {
        calls.push(cursor);
        const found = options.found ? options.found(cursor) : true;
        const start = cursor && found ? entries.findIndex((e) => e.cursor === cursor) + 1 : 0;
        return {
          cursorFound: cursor === null ? true : found,
          entries: entries.slice(start, start + limit)
        };
      }
    };
  }
  const journalCursor = (n: number): LogCursor => ({
    kind: 'journal',
    bootId: 'b'.repeat(32),
    value: `s=boot;i=${n}`
  });

  it('maps entries to records with journal cursors (boot id + cursor) and severities', async () => {
    const reader = journal([
      entry(1, { priority: 3 }),
      entry(2, { priority: 2 }),
      entry(3, { priority: 7 }),
      entry(4, { priority: 4, unit: 'edutrack-ops-api.service' })
    ]);
    const segment = await readLogSegment({
      source: journalSource(),
      cursor: null,
      signal,
      deps: { ...deps, journal: reader }
    });
    expect(segment!.records.map((r) => r.severity)).toEqual([
      'error',
      'critical',
      'debug',
      'warning'
    ]);
    expect(segment!.records[3]!.self).toBe(true);
    expect(segment!.records[0]!.occurredAt).toBe('2026-12-01T09:59:00.001Z');
    expect(segment!.from).toBeDefined();
    expect(segment!.to).toEqual(journalCursor(4));
    expect(segment!.gap).toBeUndefined();
  });

  it('rotationGapHasUnknownCount: a vacuumed cursor becomes an unknown-count journal-vacuum gap, never 0', async () => {
    const reader = journal([entry(10), entry(11)], { found: () => false });
    const recovered = await readLogSegment({
      source: journalSource(),
      cursor: journalCursor(3),
      signal,
      deps: { ...deps, journal: reader }
    });
    expect(recovered!.gap).toMatchObject({
      reason: 'journal-vacuum',
      count: null,
      sourceId: 'host-journal'
    });
    expect(recovered!.gap!.from).toEqual(journalCursor(3));
    expect(recovered!.gap!.to).toEqual(journalCursor(10));
    expect(recovered!.records).toHaveLength(2);
    expect(recovered!.from).toEqual(journalCursor(3));
  });

  it('does not advance (returns null) when the cursor is vacuumed and nothing is readable yet', async () => {
    const reader = journal([], { found: () => false });
    expect(
      await readLogSegment({
        source: journalSource(),
        cursor: journalCursor(3),
        signal,
        deps: { ...deps, journal: reader }
      })
    ).toBeNull();
  });

  it('resumes after the cursor without jumping past it', async () => {
    const reader = journal([entry(1), entry(2), entry(3)]);
    const segment = await readLogSegment({
      source: journalSource(),
      cursor: journalCursor(1),
      signal,
      deps: { ...deps, journal: reader }
    });
    expect(segment!.records.map((r) => r.message)).toEqual(['entry 2', 'entry 3']);
    expect(reader.calls).toEqual(['s=boot;i=1']);
  });

  it('auth_counts: journal auth units become per-minute class counts with no raw content', async () => {
    const mk = (n: number, message: string, minute: number) =>
      entry(n, {
        unit: 'ssh.service',
        message,
        realtimeUs: String(Date.parse(`2026-12-01T09:5${minute}:10.000Z`) * 1000)
      });
    const reader = journal([
      mk(1, 'Failed password for root from 203.0.113.9 port 22 ssh2', 8),
      mk(2, 'Failed password for admin from 203.0.113.9 port 22 ssh2', 8),
      mk(3, 'Invalid user bob from 203.0.113.9', 8),
      mk(4, 'Accepted publickey for deploy from 198.51.100.7', 9)
    ]);
    const segment = await readLogSegment({
      source: journalSource({
        id: 'auth-counts',
        mode: 'auth_counts',
        units: ['ssh.service']
      } as Partial<SourceSpec>),
      cursor: null,
      signal,
      deps: { ...deps, journal: reader }
    });
    const text = JSON.stringify(segment!.records);
    for (const leak of ['203.0.113', '198.51.100', 'root', 'admin', 'bob', 'deploy'])
      expect(text).not.toContain(leak);
    expect(segment!.records.map((r) => r.message).sort()).toEqual([
      'auth-count class=ssh-accepted count=1',
      'auth-count class=ssh-failed count=3'
    ]);
    expect(segment!.to).toEqual(journalCursor(4));
  });
});

describe('createJournalctlReader (fixture process, no real journal)', () => {
  const line = (cursor: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      __CURSOR: cursor,
      _BOOT_ID: 'c'.repeat(32),
      __REALTIME_TIMESTAMP: '1796119140000000',
      _SYSTEMD_UNIT: 'nginx.service',
      PRIORITY: '3',
      MESSAGE: 'hello',
      ...extra
    });

  it('queries units + kernel with a fixed argument vector and drops the inclusive cursor entry', async () => {
    const seen: string[][] = [];
    const reader = createJournalctlReader({
      run: async (args) => {
        seen.push([...args]);
        return { lines: [line('c1'), line('c2'), line('c3')], code: 0, stderr: '' };
      }
    });
    const result = await reader.read({
      units: ['nginx.service', 'ssh.service'],
      includeKernel: true,
      cursor: 'c1',
      limit: 2,
      signal
    });
    expect(result.cursorFound).toBe(true);
    expect(result.entries.map((e) => e.cursor)).toEqual(['c2', 'c3']);
    expect(result.entries[0]).toMatchObject({
      unit: 'nginx.service',
      priority: 3,
      message: 'hello',
      bootId: 'c'.repeat(32)
    });
    const args = seen[0]!;
    expect(args).toEqual(expect.arrayContaining(['--output=json', '--no-pager', '--cursor=c1']));
    expect(args).toContain('_SYSTEMD_UNIT=nginx.service');
    expect(args).toContain('_SYSTEMD_UNIT=ssh.service');
    expect(args).toContain('+');
    expect(args).toContain('_TRANSPORT=kernel');
  });

  it('reports cursorFound=false when the first entry is not the cursor, and uses a bounded --since on the first run', async () => {
    const seen: string[][] = [];
    const reader = createJournalctlReader({
      run: async (args) => {
        seen.push([...args]);
        return { lines: [line('c9')], code: 0, stderr: '' };
      }
    });
    expect(
      (
        await reader.read({
          units: ['a.service'],
          includeKernel: false,
          cursor: 'c1',
          limit: 5,
          signal
        })
      ).cursorFound
    ).toBe(false);
    await reader.read({
      units: ['a.service'],
      includeKernel: false,
      cursor: null,
      limit: 5,
      signal
    });
    expect(seen[1]!.some((a) => a.startsWith('--since='))).toBe(true);
    expect(seen[1]!.some((a) => a.startsWith('--cursor='))).toBe(false);
  });

  it('turns binary MESSAGE arrays into a marker and rejects a failing process', async () => {
    const reader = createJournalctlReader({
      run: async () => ({ lines: [line('c1', { MESSAGE: [104, 105] })], code: 0, stderr: '' })
    });
    const result = await reader.read({
      units: ['a.service'],
      includeKernel: false,
      cursor: null,
      limit: 5,
      signal
    });
    expect(result.entries[0]!.message).toMatch(/^\[binary data omitted/u);
    const failing = createJournalctlReader({
      run: async () => ({ lines: [], code: 1, stderr: 'boom' })
    });
    await expect(
      failing.read({ units: ['a.service'], includeKernel: false, cursor: null, limit: 5, signal })
    ).rejects.toThrow(/JOURNALCTL_FAILED/u);
  });
});

/* ------------------------------------------------------------------------------------------ */

function ackFor(segment: LogSegment): LogBatchAck {
  return {
    segmentId: segment.segmentId,
    disposition: 'stored',
    committedThrough: segment.to,
    storedCount: segment.records.length,
    gapCount: 0
  };
}

function clock() {
  let time = 1_000_000;
  const controller = new AbortController();
  return {
    controller,
    now: () => time,
    advance(ms: number) {
      time += ms;
    }
  };
}

async function runUntil(input: {
  manifest: readonly SourceSpec[];
  checkpoint: ReturnType<typeof createMemoryCursorStore>;
  transport: (segment: LogSegment) => Promise<LogBatchAck>;
  spoolBytes: number;
  spool?: SpoolStore;
  ticks: number;
  statuses?: WriterStatus[];
}) {
  const c = clock();
  let ticks = 0;
  const sleeps: number[] = [];
  await runLogWriter({
    manifest: input.manifest,
    checkpoint: input.checkpoint,
    transport: input.transport,
    spoolBytes: input.spoolBytes,
    signal: c.controller.signal,
    spool: input.spool,
    onStatus: (status) => input.statuses?.push(status),
    deps: {
      ...deps,
      now: () => NOW,
      clockMs: c.now,
      pollMs: 1000,
      ...(input.segmentBytes ? { segmentBytes: input.segmentBytes } : {}),
      backoffBaseMs: 1000,
      backoffMaxMs: 8000,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        c.advance(ms);
        ticks += 1;
        if (ticks >= input.ticks) c.controller.abort();
      }
    }
  });
  return { sleeps };
}

describe('runLogWriter', () => {
  it('checkpointFollowsAckAcrossRestart: the cursor moves only on ACK, and a restart resumes from it', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'a\nb\n');
    const source = fileSource(dir);
    const checkpoint = createMemoryCursorStore();
    const sent: LogSegment[] = [];

    // receiver down: nothing is ACKed, cursor stays null
    await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: 1_000_000,
      ticks: 2,
      transport: async (segment) => {
        sent.push(segment);
        throw new LogTransportError('down', { retryable: true });
      }
    });
    expect(await checkpoint.get('nginx-error')).toBeNull();

    // restart (fresh in-memory spool): same segment is re-read from the durable cursor and is now ACKed
    sent.length = 0;
    await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: 1_000_000,
      ticks: 2,
      transport: async (segment) => {
        sent.push(segment);
        return ackFor(segment);
      }
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.records.map((r) => r.message)).toEqual(['a', 'b']);
    expect(await checkpoint.get('nginx-error')).toEqual(sent[0]!.to);

    // new data after restart #2: only the new line is sent
    appendFileSync(join(dir, 'error.log'), 'c\n');
    sent.length = 0;
    await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: 1_000_000,
      ticks: 2,
      transport: async (segment) => {
        sent.push(segment);
        return ackFor(segment);
      }
    });
    expect(sent.flatMap((s) => s.records.map((r) => r.message))).toEqual(['c']);
  });

  it('redactsBeforeSpool: what reaches the spool and the transport is already redacted', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'oops password=FAKE-hunter2 and token: FAKE-tok\n');
    const spool = createMemorySpool();
    const transported: string[] = [];
    await runUntil({
      manifest: [fileSource(dir)],
      checkpoint: createMemoryCursorStore(),
      spoolBytes: 1_000_000,
      spool,
      ticks: 1,
      transport: async (segment) => {
        transported.push(JSON.stringify(segment));
        throw new LogTransportError('503', { retryable: true, status: 503 });
      }
    });
    const spooled = JSON.stringify((await spool.list()).map((e) => e.segment));
    expect(spooled).not.toContain('FAKE-hunter2');
    expect(spooled).not.toContain('FAKE-tok');
    expect(transported.join()).not.toContain('FAKE-hunter2');
    expect(spooled).toContain('[REDACTED]');
  });

  it('spoolFullBacksOffWithoutUsingReceiverSpill: a refusing receiver fills only the spool cap, degraded is reported, backoff grows, and nothing is lost after ACKs resume', async () => {
    const dir = tmp();
    const lines = Array.from(
      { length: 200 },
      (_, i) => `line-${String(i).padStart(3, '0')} ${'x'.repeat(60)}`
    );
    writeFileSync(join(dir, 'error.log'), `${lines.join('\n')}\n`);
    const source = fileSource(dir);
    const checkpoint = createMemoryCursorStore();
    const spool = createMemorySpool();
    const statuses: WriterStatus[] = [];
    const cap = 6_000;
    let refuse = true;
    const delivered: string[] = [];
    const quota = readLogQuota({
      OPS_LOG_SPILL_BYTES: '50000000',
      OPS_LOG_SPOOL_BYTES: String(cap)
    });
    expect(quota.spillBytes).toBeGreaterThan(cap); // receiver still has plenty of spill...
    const transport = async (segment: LogSegment) => {
      if (refuse) throw new LogTransportError('503', { retryable: true, status: 503 });
      delivered.push(...segment.records.map((r) => r.message));
      return ackFor(segment);
    };
    // small segments so that several fit in the spool
    const run = await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: quota.spoolBytes,
      spool,
      ticks: 6,
      statuses,
      transport
    });
    const used = (await spool.list()).reduce((sum, e) => sum + e.bytes, 0);
    expect(used).toBeLessThanOrEqual(cap); // ...but the writer never exceeds its own spool cap
    expect(used).toBeGreaterThan(0);
    expect(statuses.some((s) => s.state === 'degraded' && s.reason === 'spool-full')).toBe(true);
    expect(await checkpoint.get('nginx-error')).toBeNull();
    // exponential backoff, capped
    const backoffs = run.sleeps.filter((ms) => ms >= 1000);
    expect(Math.max(...backoffs)).toBeLessThanOrEqual(8000);

    // receiver recovers: backlog first, then the rest, in order, each line exactly once
    refuse = false;
    await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: quota.spoolBytes,
      spool,
      ticks: 40,
      statuses,
      transport
    });
    expect(delivered).toEqual(lines);
    expect((await spool.list()).length).toBe(0);
    expect(statuses.at(-1)).toMatchObject({ state: 'ok' });
  });

  it('cap downshift after restart: a persisted backlog bigger than the new cap is sent first and nothing new is enqueued on top of it', async () => {
    const dir = tmp();
    const spoolDir = join(dir, 'spool');
    const logDir = join(dir, 'logs');
    mkdirSync(logDir);
    const lines = Array.from({ length: 120 }, (_, i) => `l${i} ${'y'.repeat(80)}`);
    writeFileSync(join(logDir, 'error.log'), `${lines.join('\n')}\n`);
    const source = fileSource(logDir);
    const checkpoint = createMemoryCursorStore();
    const total = async () =>
      (await createFileSpool(spoolDir).list()).reduce((sum, e) => sum + e.bytes, 0);

    // before restart: big cap, receiver down => several segments spooled on disk
    await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: 40_000,
      segmentBytes: 4_000,
      spool: createFileSpool(spoolDir),
      ticks: 2,
      transport: async () => {
        throw new LogTransportError('503', { retryable: true, status: 503 });
      }
    });
    const before = await createFileSpool(spoolDir).list();
    const beforeBytes = before.reduce((sum, e) => sum + e.bytes, 0);
    expect(before.length).toBeGreaterThan(2);

    // restart with a cap smaller than the backlog (OPS_LOG_SPOOL_BYTES downshift); receiver is back
    const newCap = Math.floor(beforeBytes / 3);
    const delivered: string[] = [];
    const sentIds: string[] = [];
    const totals: number[] = [];
    await runUntil({
      manifest: [source],
      checkpoint,
      spoolBytes: newCap,
      segmentBytes: 4_000,
      spool: createFileSpool(spoolDir),
      ticks: 60,
      transport: async (segment) => {
        totals.push(await total());
        sentIds.push(segment.segmentId);
        delivered.push(...segment.records.map((r) => r.message));
        return ackFor(segment);
      }
    });
    // the persisted backlog goes out first, in order
    expect(sentIds.slice(0, before.length)).toEqual(before.map((e) => e.segment.segmentId));
    // while the spool is above the new cap it only shrinks: nothing is enqueued on top of it
    expect(totals[0]).toBe(beforeBytes);
    for (let i = 1; i < totals.length; i += 1) {
      if (totals[i - 1]! > newCap) expect(totals[i]).toBeLessThan(totals[i - 1]!);
      expect(totals[i]).toBeLessThanOrEqual(Math.max(newCap, beforeBytes));
    }
    // everything is delivered exactly once, in order, from the right cursor
    expect(delivered).toEqual(lines);
    expect(await total()).toBe(0);
  });

  it('keeps the other sources flowing when one source fails to read, and reports read-error', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'ok-line\n');
    const failing: JournalReader = {
      read: async () => {
        throw new Error('EIO');
      }
    };
    const statuses: WriterStatus[] = [];
    const sent: string[] = [];
    const c = clock();
    let ticks = 0;
    await runLogWriter({
      manifest: [journalSource(), fileSource(dir)],
      checkpoint: createMemoryCursorStore(),
      transport: async (segment) => {
        sent.push(segment.sourceId);
        return ackFor(segment);
      },
      spoolBytes: 1_000_000,
      signal: c.controller.signal,
      onStatus: (s) => statuses.push(s),
      deps: {
        ...deps,
        journal: failing,
        pollMs: 10,
        sleep: async () => {
          ticks += 1;
          if (ticks >= 2) c.controller.abort();
        }
      }
    });
    expect(sent).toEqual(['nginx-error']);
    expect(statuses.some((s) => s.sourceId === 'host-journal' && s.reason === 'read-error')).toBe(
      true
    );
  });

  it('rejects an ACK for another segment instead of advancing the cursor', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'error.log'), 'a\n');
    const checkpoint = createMemoryCursorStore();
    await runUntil({
      manifest: [fileSource(dir)],
      checkpoint,
      spoolBytes: 1_000_000,
      ticks: 2,
      transport: async (segment) => ({ ...ackFor(segment), segmentId: sha('other') })
    });
    expect(await checkpoint.get('nginx-error')).toBeNull();
  });
});

describe('durable stores', () => {
  it('file cursor store persists atomically with private permissions and survives a restart', async () => {
    const dir = tmp();
    const store = createFileCursorStore(join(dir, 'state'));
    const cursor: LogCursor = {
      kind: 'file',
      device: '1',
      inode: '2',
      byteOffset: '33',
      generation: 4
    };
    await store.advance('src', {
      segmentId: sha('x'),
      disposition: 'stored',
      committedThrough: cursor,
      storedCount: 1,
      gapCount: 0
    });
    expect(await createFileCursorStore(join(dir, 'state')).get('src')).toEqual(cursor);
    expect(await createFileCursorStore(join(dir, 'state')).get('missing')).toBeNull();
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, 'state')).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it('file cursor store treats a corrupt file as no checkpoint rather than crashing', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'state'));
    writeFileSync(join(dir, 'state', 'cursors.json'), '{broken');
    expect(await createFileCursorStore(join(dir, 'state')).get('src')).toBeNull();
  });

  it('file spool keeps order, reports bytes and removes by segment id', async () => {
    const dir = tmp();
    const spool = createFileSpool(join(dir, 'spool'));
    const seg = (n: number): LogSegment => ({
      segmentId: sha(`s${n}`),
      sourceId: 'src',
      from: { kind: 'journal', bootId: 'b', value: `${n}` },
      to: { kind: 'journal', bootId: 'b', value: `${n + 1}` },
      records: []
    });
    const bytes = await spool.put(seg(1));
    await spool.put(seg(2));
    await spool.put(seg(3));
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(seg(1))));
    expect((await spool.list()).map((e) => e.segment.segmentId)).toEqual([
      sha('s1'),
      sha('s2'),
      sha('s3')
    ]);
    await spool.remove(sha('s2'));
    expect(
      (await createFileSpool(join(dir, 'spool')).list()).map((e) => e.segment.segmentId)
    ).toEqual([sha('s1'), sha('s3')]);
    expect(statSync(join(dir, 'spool')).mode & 0o777).toBe(0o700);
    const files = readdirSync(join(dir, 'spool'));
    expect(statSync(join(dir, 'spool', files[0]!)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, 'spool', `${files[0]}.tmp`))).toBe(false);
  });
});

describe('createHttpTransport', () => {
  const segment: LogSegment = {
    segmentId: sha('t'),
    sourceId: 'nginx-error',
    from: { kind: 'journal', bootId: 'b', value: '1' },
    to: { kind: 'journal', bootId: 'b', value: '2' },
    records: []
  };
  const ack: LogBatchAck = { ...ackFor(segment) };

  it('signs the raw body with the writer key id and a fresh nonce, and returns the ACK', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const transport = createHttpTransport({
      baseUrl: 'http://127.0.0.1:3102',
      secret: async () => 'writer-secret',
      now: () => NOW,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        return new Response(JSON.stringify(ack), { status: 202 });
      }
    });
    expect(await transport(segment)).toEqual(ack);
    const headers = new Headers(calls[0]!.init.headers);
    expect(calls[0]!.url).toBe('http://127.0.0.1:3102/internal/v1/logs/batch');
    expect(headers.get('x-ops-key-id')).toBe('ops-log-writer-v1');
    const verified = await verifyServerIngestRequest({
      method: 'POST',
      path: '/internal/v1/logs/batch',
      timestamp: headers.get('x-ops-timestamp')!,
      nonce: headers.get('x-ops-nonce')!,
      rawBody: calls[0]!.init.body as string,
      signature: headers.get('x-ops-signature')!,
      secret: 'writer-secret',
      nonceStore: new InMemoryNonceStore(),
      now: NOW
    });
    expect(verified).toMatchObject({ ok: true });
  });

  it('maps 503 + Retry-After to a retryable error, 4xx to a non-retryable one, and refuses non-loopback targets', async () => {
    const make = (status: number, headers: Record<string, string> = {}) =>
      createHttpTransport({
        baseUrl: 'http://127.0.0.1:3102',
        secret: async () => 's',
        now: () => NOW,
        fetch: async () => new Response('{"code":"X"}', { status, headers })
      });
    await expect(make(503, { 'retry-after': '7' })(segment)).rejects.toMatchObject({
      retryable: true,
      status: 503,
      retryAfterMs: 7000
    });
    await expect(make(400)(segment)).rejects.toMatchObject({ retryable: false, status: 400 });
    await expect(make(401)(segment)).rejects.toMatchObject({ retryable: false, status: 401 });
    expect(() =>
      createHttpTransport({ baseUrl: 'http://203.0.113.5:3102', secret: async () => 's' })
    ).toThrow(/LOG_WRITER_TARGET_NOT_LOOPBACK/u);
  });

  it('treats a network failure and a malformed ACK as retryable', async () => {
    const down = createHttpTransport({
      baseUrl: 'http://127.0.0.1:3102',
      secret: async () => 's',
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      }
    });
    await expect(down(segment)).rejects.toMatchObject({ retryable: true });
    const bad = createHttpTransport({
      baseUrl: 'http://127.0.0.1:3102',
      secret: async () => 's',
      fetch: async () => new Response('{"nope":1}', { status: 202 })
    });
    await expect(bad(segment)).rejects.toMatchObject({ retryable: true });
  });
});

describe('readWriterConfig', () => {
  it('reads manifest path, spool cap (OPS_LOG_SPOOL_BYTES via readLogQuota) and loopback target from the environment', () => {
    const config = readWriterConfig({
      OPS_LOG_SOURCE_MANIFEST: '/etc/edutrack-ops/logagent/sources.json',
      OPS_LOG_SPOOL_BYTES: '52428800',
      STATE_DIRECTORY: '/var/lib/edutrack-ops-logagent',
      CREDENTIALS_DIRECTORY: '/run/credentials/x'
    });
    expect(config).toMatchObject({
      manifestPath: '/etc/edutrack-ops/logagent/sources.json',
      spoolBytes: 52_428_800,
      stateDirectory: '/var/lib/edutrack-ops-logagent',
      secretPath: '/run/credentials/x/ops-log-writer-hmac',
      baseUrl: 'http://127.0.0.1:3102'
    });
    expect(
      readWriterConfig({
        OPS_LOG_SOURCE_MANIFEST: '/m',
        STATE_DIRECTORY: '/s',
        CREDENTIALS_DIRECTORY: '/c'
      }).spoolBytes
    ).toBe(readLogQuota({}).spoolBytes);
  });

  it('fails closed without manifest, state directory or credentials directory', () => {
    expect(() => readWriterConfig({})).toThrow(/LOG_WRITER_CONFIG/u);
    expect(() => readWriterConfig({ OPS_LOG_SOURCE_MANIFEST: '/m' })).toThrow(/LOG_WRITER_CONFIG/u);
    expect(() =>
      readWriterConfig({ OPS_LOG_SOURCE_MANIFEST: '/m', STATE_DIRECTORY: '/s' })
    ).toThrow(/LOG_WRITER_CONFIG/u);
  });
});

describe('contract with the receiver (OM-21b)', () => {
  it('the shipped sources.json loads in the receiver allowlist and every segment the writer produces is accepted unchanged', async () => {
    const manifestPath = new URL('../../../../deploy/ops/logagent/sources.json', import.meta.url)
      .pathname;
    const sources = loadLogSourceAllowlist(manifestPath);
    expect([...sources.keys()]).toEqual(
      expect.arrayContaining(['nginx-access', 'nginx-error', 'host-journal', 'auth-counts'])
    );

    const stored: LogSegment[] = [];
    const accept = createLogBatchAcceptor({
      secret: async () => 'contract-secret',
      nonceStore: new InMemoryNonceStore(),
      sources,
      quota: readLogQuota({}),
      repository: {
        isLogIngestEnabled: async () => true,
        acceptLogSegment: async (input: { segment: LogSegment }) => {
          stored.push(input.segment);
          return ackFor(input.segment);
        }
      } as never,
      readFreeBytes: async () => 50_000_000_000,
      now: () => NOW
    });
    const transport = createHttpTransport({
      baseUrl: 'http://127.0.0.1:3102',
      secret: async () => 'contract-secret',
      now: () => NOW,
      fetch: async (_url, init) => {
        try {
          const ack = await accept(
            Buffer.from(init!.body as string),
            Object.fromEntries(new Headers(init!.headers))
          );
          return new Response(JSON.stringify(ack), { status: 202 });
        } catch (error) {
          const rejection = error as LogBatchRejection;
          return new Response(JSON.stringify({ code: rejection.code }), {
            status: rejection.status ?? 500
          });
        }
      }
    });
    expect(LOG_WRITER_KEY_ID).toBe('ops-log-writer-v1');

    const dir = tmp();
    const file = join(dir, 'error.log');
    writeFileSync(
      file,
      [
        '2026-12-01T09:59:58.000Z ERROR REQ_abc123 boom password=FAKE-x',
        '    at stack()',
        '{"at":"2026-12-01T09:59:59.000Z","status":502,"request_id":"REQ_q1"}',
        `${'z'.repeat(70_000)}`
      ].join('\n') + '\n'
    );
    const fileSegment = (await readLogSegment({
      source: fileSource(dir, { id: 'nginx-error' }),
      cursor: null,
      signal,
      deps
    }))!;
    truncateSync(file, 0);
    writeFileSync(file, 'after\n');
    const gapSegment = (await readLogSegment({
      source: fileSource(dir, { id: 'nginx-error' }),
      cursor: fileSegment.to,
      signal,
      deps
    }))!;
    expect(gapSegment.gap).toBeDefined();

    const entries: JournalEntry[] = [1, 2, 3].map((n) => ({
      cursor: `s=x;i=${n}`,
      bootId: 'd'.repeat(32),
      realtimeUs: String(Date.parse('2026-12-01T09:59:00.000Z') * 1000),
      unit: n === 3 ? 'ssh.service' : 'nginx.service',
      priority: 3,
      message: n === 3 ? 'Failed password for root from 203.0.113.9' : `entry ${n}`
    }));
    const journalReader: JournalReader = {
      read: async ({ cursor }) => ({
        cursorFound: false,
        entries: cursor === null ? entries : entries.slice(1)
      })
    };
    const journalSegment = (await readLogSegment({
      source: journalSource({ id: 'host-journal' }),
      cursor: null,
      signal,
      deps: { ...deps, journal: journalReader }
    }))!;
    const vacuumSegment = (await readLogSegment({
      source: journalSource({ id: 'host-journal' }),
      cursor: { kind: 'journal', bootId: 'd'.repeat(32), value: 'gone' },
      signal,
      deps: { ...deps, journal: journalReader }
    }))!;
    expect(vacuumSegment.gap).toMatchObject({ reason: 'journal-vacuum', count: null });
    const authSegment = (await readLogSegment({
      source: journalSource({ id: 'auth-counts', mode: 'auth_counts' } as Partial<SourceSpec>),
      cursor: null,
      signal,
      deps: { ...deps, journal: journalReader }
    }))!;

    for (const segment of [fileSegment, gapSegment, journalSegment, vacuumSegment, authSegment]) {
      const ack = await transport(segment);
      expect(ack.segmentId).toBe(segment.segmentId);
    }
    expect(stored).toHaveLength(5);
    // what the receiver was given is exactly what the writer spooled (already redacted)
    expect(JSON.stringify(stored[0])).not.toContain('FAKE-x');
    expect(stored[0]!.records[0]!.message).toBe(
      '2026-12-01T09:59:58.000Z ERROR REQ_abc123 boom password=[REDACTED]\n    at stack()'
    );
    expect(Buffer.byteLength(JSON.stringify(fileSegment))).toBeLessThanOrEqual(1_048_576);
  });
});

void readFileSync;
