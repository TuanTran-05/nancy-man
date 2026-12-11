import { createHash } from 'node:crypto';

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import type {
  LogBatchAck,
  LogRecord,
  LogSegment
} from '../../../../../packages/contracts/src/opsLogs.js';
import { createIngestOnlyApi } from '../../ingestApp.js';
import { createOpsApi } from '../../index.js';
import { InMemoryNonceStore, signServerIngestRequest } from '../ingest/hmac.js';
import { readLogQuota, type LogQuota } from './logQuota.js';
import {
  createLogBatchAcceptor,
  createLogBatchRouter,
  redactLogMessage,
  type LogSourceAllowlist
} from './logBatchRoutes.js';
import { LogBatchRejection, planSegmentAdmission } from './postgresLogBatchRepository.js';

const PATH = '/internal/v1/logs/batch';
const SECRET = 'writer-secret-for-tests';
const quota = readLogQuota({});
const sha = (seed: string) => createHash('sha256').update(seed).digest('hex');

function record(index: number, overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    id: sha(`record-${index}`),
    occurredAt: '2026-12-01T10:00:00.000Z',
    sourceId: 'nginx-access',
    unit: 'nginx.service',
    severity: 'error',
    message: `message ${index}`,
    self: false,
    ...overrides
  };
}

function segment(
  records: LogRecord[] = [record(1)],
  overrides: Partial<LogSegment> = {}
): LogSegment {
  return {
    segmentId: sha(`segment-${records.map((r) => r.id).join(',')}`),
    sourceId: 'nginx-access',
    from: { kind: 'journal', bootId: 'boot-1', value: 's=1' },
    to: { kind: 'journal', bootId: 'boot-1', value: 's=9' },
    records,
    ...overrides
  };
}

const storedAck = (s: LogSegment): LogBatchAck => ({
  segmentId: s.segmentId,
  disposition: 'stored',
  committedThrough: s.to,
  storedCount: s.records.length,
  gapCount: 0
});

const sources: LogSourceAllowlist = new Map([['nginx-access', { redaction: 'standard' as const }]]);
const NOW = new Date('2026-12-01T10:00:30.000Z');

function setup(
  overrides: {
    repository?: Partial<{
      acceptLogSegment: (input: Record<string, unknown>) => Promise<LogBatchAck>;
      isLogIngestEnabled: () => Promise<boolean>;
    }>;
    secret?: string | null;
    freeBytes?: number;
    nonceStore?: InMemoryNonceStore;
  } = {}
) {
  const acceptLogSegment = vi.fn(
    overrides.repository?.acceptLogSegment ??
      (async (input: Record<string, unknown>) =>
        storedAck((input as { segment: LogSegment }).segment))
  );
  const accept = createLogBatchAcceptor({
    secret: async () => (overrides.secret === undefined ? SECRET : overrides.secret),
    nonceStore: overrides.nonceStore ?? new InMemoryNonceStore(),
    sources,
    quota,
    repository: {
      acceptLogSegment: acceptLogSegment as never,
      isLogIngestEnabled: overrides.repository?.isLogIngestEnabled ?? (async () => true)
    },
    readFreeBytes: async () => overrides.freeBytes ?? 10_000_000_000,
    now: () => NOW
  });
  const logsBatch = createLogBatchRouter({ accept });
  const app = createIngestOnlyApi({
    ingest: {
      browser: { ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }) },
      server: {
        ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }),
        ingestBatch: async () => ({ status: 401, accepted: false as const, code: 'X' })
      },
      browserCorsOrigins: []
    },
    logsBatch
  });
  return { app, acceptLogSegment };
}

let nonceCounter = 0;
function signed(
  app: express.Express,
  body: unknown,
  overrides: {
    keyId?: string;
    secret?: string;
    timestamp?: string;
    nonce?: string;
    raw?: string;
  } = {}
) {
  const raw = overrides.raw ?? JSON.stringify(body);
  nonceCounter += 1;
  const nonce = overrides.nonce ?? `nonce-${String(nonceCounter).padStart(16, '0')}`;
  const timestamp = overrides.timestamp ?? NOW.toISOString();
  const signature = signServerIngestRequest({
    method: 'POST',
    path: PATH,
    timestamp,
    nonce,
    rawBody: raw,
    secret: overrides.secret ?? SECRET
  });
  return request(app)
    .post(PATH)
    .set('content-type', 'application/json')
    .set('X-Ops-Key-Id', overrides.keyId ?? 'ops-log-writer-v1')
    .set('X-Ops-Timestamp', timestamp)
    .set('X-Ops-Nonce', nonce)
    .set('X-Ops-Signature', signature)
    .send(raw);
}

describe('POST /internal/v1/logs/batch', () => {
  it('accepts a signed segment with 202, hands the quota/free bytes/receivedAt to the repository and redacts first', async () => {
    const { app, acceptLogSegment } = setup();
    const s = segment([
      record(1, { message: 'login password=hunter2 Authorization: Bearer abc.def.ghi' })
    ]);
    const response = await signed(app, s);
    expect(response.status).toBe(202);
    expect(response.body).toEqual(storedAck(s));
    const call = acceptLogSegment.mock.calls[0]![0] as {
      segment: LogSegment;
      quota: LogQuota;
      freeBytes: number;
      receivedAt: Date;
    };
    expect(call.quota).toEqual(quota);
    expect(call.freeBytes).toBe(10_000_000_000);
    expect(call.receivedAt).toEqual(NOW);
    expect(call.segment.records[0]!.message).not.toContain('hunter2');
    expect(call.segment.records[0]!.message).not.toContain('abc.def.ghi');
  });

  it('F2: strips NUL/control characters from the message so one record cannot poison the source (stored text has none)', async () => {
    const { app, acceptLogSegment } = setup();
    const s = segment([
      record(1, { message: 'before\u0000after\u0001 pass\u0000word=hunter2\tkeep\nline' })
    ]);
    const response = await signed(app, s);
    expect(response.status).toBe(202);
    const stored = (acceptLogSegment.mock.calls[0]![0] as { segment: LogSegment }).segment
      .records[0]!.message;
    // eslint-disable-next-line no-control-regex
    expect(stored).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u);
    expect(stored).toContain('beforeafter');
    expect(stored).toContain('keep\nline');
    // control chars are removed BEFORE redaction, so a NUL cannot be used to split a keyword
    expect(stored).not.toContain('hunter2');
  });

  it('F2: rejects control characters in metadata fields (unit, requestId, release, cursor) with 400 and never reaches the store', async () => {
    const { app, acceptLogSegment } = setup();
    const bad = [
      segment([record(1, { unit: 'nginx\u0000.service' })]),
      segment([record(2, { requestId: 'req\u0000id' })]),
      segment([record(3, { release: 'r\u0000' })]),
      segment([record(4)], { to: { kind: 'journal', bootId: 'boot-1', value: 's=\u00009' } })
    ];
    for (const s of bad) expect((await signed(app, s)).status).toBe(400);
    expect(acceptLogSegment).not.toHaveBeenCalled();
  });

  it('F3: writer nonces live in their own namespace and do not consume the plain ingest nonce', async () => {
    const nonceStore = new InMemoryNonceStore();
    const { app } = setup({ nonceStore });
    const nonce = 'shared-nonce-000000001';
    expect((await signed(app, segment(), { nonce })).status).toBe(202);
    const now = NOW.getTime();
    const expiresAt = new Date(now + 60_000);
    // the ingest path would consume the bare nonce: it must still be free,
    expect(await nonceStore.consume(nonce, expiresAt, NOW)).toBe(true);
    // while the prefixed one is already taken by the log writer.
    expect(await nonceStore.consume(`log-writer-v1:${nonce}`, expiresAt, NOW)).toBe(false);
  });

  it('rejects a wrong key id, wrong secret, replayed nonce and stale timestamp without touching the repository', async () => {
    const { app, acceptLogSegment } = setup();
    const s = segment();
    expect((await signed(app, s, { keyId: 'ops-log-writer-v2' })).status).toBe(401);
    expect((await signed(app, s, { secret: 'other' })).status).toBe(401);
    expect((await signed(app, s, { timestamp: '2026-12-01T10:05:00.000Z' })).status).toBe(401);
    expect((await signed(app, s, { nonce: 'replayed-nonce-000001' })).status).toBe(202);
    const replay = await signed(app, s, { nonce: 'replayed-nonce-000001' });
    expect(replay.status).toBe(401);
    expect(replay.body).toEqual({ accepted: false, code: 'REPLAYED_NONCE' });
    expect(acceptLogSegment).toHaveBeenCalledTimes(1);
  });

  it('rejects a source outside the allowlist and a record whose source differs from the segment', async () => {
    const { app, acceptLogSegment } = setup();
    const unknown = await signed(
      app,
      segment([record(1, { sourceId: 'ssh-auth' })], { sourceId: 'ssh-auth' })
    );
    expect(unknown.status).toBe(403);
    expect(unknown.body.code).toBe('SOURCE_NOT_ALLOWED');
    const mixed = await signed(app, segment([record(1, { sourceId: 'other' })]));
    expect(mixed.status).toBe(400);
    expect(acceptLogSegment).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON, schema violations and duplicate record ids with 4xx', async () => {
    const { app, acceptLogSegment } = setup();
    expect((await signed(app, null, { raw: '{not json' })).status).toBe(400);
    expect((await signed(app, { segmentId: 'x' })).status).toBe(400);
    const bad = segment([record(1, { severity: 'fatal' as never })]);
    expect((await signed(app, bad)).status).toBe(400);
    const dup = segment([record(1), record(1)]);
    expect((await signed(app, dup)).status).toBe(400);
    const naive = segment([record(1, { occurredAt: '2026-12-01 10:00:00' })]);
    expect((await signed(app, naive)).status).toBe(400);
    expect(acceptLogSegment).not.toHaveBeenCalled();
  });

  it('caps one request at 256 records and 1 MiB (413), and requires application/json', async () => {
    const { app, acceptLogSegment } = setup();
    const many = segment(Array.from({ length: 257 }, (_, index) => record(index)));
    expect((await signed(app, many)).status).toBe(413);
    const huge = await request(app)
      .post(PATH)
      .set('content-type', 'application/json')
      .send(JSON.stringify({ pad: 'x'.repeat(1_048_577) }));
    expect(huge.status).toBe(413);
    const wrongType = await request(app).post(PATH).set('content-type', 'text/plain').send('{}');
    expect(wrongType.status).toBe(415);
    expect(acceptLogSegment).not.toHaveBeenCalled();
  });

  it('fails closed with 503 + Retry-After when the secret is missing, the flag is OFF, or the store cannot ACK', async () => {
    const missing = setup({ secret: null });
    const r1 = await signed(missing.app, segment());
    expect(r1.status).toBe(503);
    expect(r1.headers['retry-after']).toBeDefined();

    const off = setup({ repository: { isLogIngestEnabled: async () => false } });
    const r2 = await signed(off.app, segment());
    expect(r2.status).toBe(503);
    expect(r2.body.code).toBe('LOG_INGEST_DISABLED');
    expect(r2.headers['retry-after']).toBeDefined();
    expect(off.acceptLogSegment).not.toHaveBeenCalled();

    const capped = setup({
      repository: {
        acceptLogSegment: async () => {
          throw new LogBatchRejection(503, 'LOG_GAP_CAP_REACHED', 30);
        }
      }
    });
    const r3 = await signed(capped.app, segment());
    expect(r3.status).toBe(503);
    expect(r3.headers['retry-after']).toBe('30');
    expect(r3.body).toEqual({ accepted: false, code: 'LOG_GAP_CAP_REACHED' });

    const broken = setup({
      repository: {
        acceptLogSegment: async () => {
          throw new Error('connection terminated');
        }
      }
    });
    const r4 = await signed(broken.app, segment());
    expect(r4.status).toBe(503);
    expect(JSON.stringify(r4.body)).not.toContain('connection terminated');
  });

  it('is served only by the ingest listener: absent on the legacy app and on other paths', async () => {
    const legacy = createOpsApi({
      ingest: {
        browser: { ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false as const, code: 'X' }),
          ingestBatch: async () => ({ status: 401, accepted: false as const, code: 'X' })
        },
        browserCorsOrigins: []
      }
    });
    expect((await request(legacy).post(PATH).send('{}')).status).toBe(404);
    const { app } = setup();
    expect((await request(app).get(PATH)).status).toBe(404);
    expect((await request(app).post('/internal/v1/logs/other').send('{}')).status).toBe(404);
    expect((await request(app).post('/api/v1/logs/batch').send('{}')).status).toBe(404);
  });
});

describe('redactLogMessage', () => {
  it.each([
    ['password=hunter2 next', 'hunter2'],
    ['token: abcdef123456 more', 'abcdef123456'],
    ['Authorization: Bearer abc.def.ghi', 'abc.def.ghi'],
    ['GET /x?api_key=SECRETKEY&b=1', 'SECRETKEY'],
    ['connect postgres://user:p4ss@db:5432/x', 'p4ss'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl end', 'eyJhbGciOiJIUzI1NiJ9'],
    ['Cookie: session=abc123; other=1', 'abc123'],
    ['-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----', 'MIIEvQ'],
    // F1 (review OM-21B): suffix key names, JSON logs, whole cookie header, any Authorization scheme
    ['access_token=abc123SECRET', 'abc123SECRET'],
    ['client_secret=abc123SECRET', 'abc123SECRET'],
    ['refresh_token: abc123SECRET', 'abc123SECRET'],
    ['{"password":"abc123SECRET"}', 'abc123SECRET'],
    ['{"token": "abc123SECRET"}', 'abc123SECRET'],
    ['{"access_token":"abc123SECRET","ok":1}', 'abc123SECRET'],
    ["{'client_secret': 'abc123SECRET'}", 'abc123SECRET'],
    ['{"password":"with \\"quote\\" abc123SECRET tail"}', 'abc123SECRET'],
    ['Cookie: sid=abc123; other=zzzSECRET2', 'zzzSECRET2'],
    ['Cookie: sid=abc123; other=zzzSECRET2', 'abc123'],
    ['Set-Cookie: a=1; b=zzzSECRET2; HttpOnly', 'zzzSECRET2'],
    ['Authorization: Token abc123SECRET', 'abc123SECRET'],
    ['Authorization: Digest username="u", response="abc123SECRET"', 'abc123SECRET'],
    ['authorization=Token abc123SECRET', 'abc123SECRET'],
    ['X-Api-Key: abc123SECRET', 'abc123SECRET'],
    ['db_password=abc123SECRET&x=1', 'abc123SECRET'],
    // double-stringified JSON (OM-21B review r1 observation, closed in OM-22 with the shared redactor)
    ['{\\"password\\":\\"abc123SECRET\\",\\"ok\\":1}', 'abc123SECRET'],
    ['{\\"access_token\\":\\"abc123SECRET\\"}', 'abc123SECRET']
  ])('removes the secret from %j', (message, secret) => {
    const out = redactLogMessage(message, 'standard');
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });

  it('stays linear on adversarial 8 KiB messages (no regex backtracking blow-up)', () => {
    const hostile = [
      'token'.repeat(1640),
      'a'.repeat(8192),
      'a_token-'.repeat(1024),
      `${'cookie'.repeat(1365)}=`,
      `${'x'.repeat(8000)}token${'"'.repeat(100)}`,
      'k="'.repeat(2700)
    ];
    const started = Date.now();
    for (const message of hostile) redactLogMessage(message, 'strict');
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it.each([
    ['GET /receipt/RCPTTOKEN111 HTTP/1.1', 'RCPTTOKEN111'],
    ['GET /api/v1/receipt-public/RCPTTOKEN222/docx', 'RCPTTOKEN222'],
    ['GET /result/RESTOKEN333', 'RESTOKEN333'],
    [
      'open() failed "/var/www/receipt/RCPTTOKEN444" request: "GET /receipt/RCPTTOKEN444"',
      'RCPTTOKEN444'
    ],
    ["DETAIL:  parameters: $1 = 'SECRETBIND', $2 = 'x'", 'SECRETBIND'],
    ["STATEMENT:  INSERT INTO t VALUES ('SECRETLIT')", 'SECRETLIT'],
    ['DETAIL:  Key (email)=(a@b.com) already exists.', 'a@b.com'],
    ['DETAIL:  Failing row contains (1, SECRETROW).', 'SECRETROW'],
    ['retry with token tok4Bare99xyz now', 'tok4Bare99xyz'],
    ['password hunter2abc rejected', 'hunter2abc']
  ])('F1 (standard policy) removes %j', (message, secret) => {
    expect(redactLogMessage(message, 'standard')).not.toContain(secret);
  });

  it.each([
    ['GET /lookup?name=Nguyen Van A&phone=0987654321', ['Nguyen Van A', '0987654321']],
    ['call +84 912 345 678 or 0987.654.321', ['912 345 678', '0987.654.321']],
    ['user a.b@example.com failed', ['a.b@example.com']]
  ])('F1 (strict policy) masks PII in %j', (message, secrets) => {
    const out = redactLogMessage(message, 'strict');
    for (const secret of secrets) expect(out).not.toContain(secret);
  });

  it('F1 keeps ordinary text, hostnames and short numbers readable', () => {
    for (const text of [
      'upstream timed out (110) while reading response',
      'hostname=web1 unit name check ok',
      'token expired for request',
      'GET /resultado/list 200 12ms',
      'pid 12345 exited with code 0'
    ]) {
      expect(redactLogMessage(text, 'strict')).toBe(text);
    }
  });

  it('leaves ordinary messages untouched and masks e-mail addresses only under the strict policy', () => {
    expect(redactLogMessage('GET /healthz 200 12ms', 'standard')).toBe('GET /healthz 200 12ms');
    expect(redactLogMessage('{"status":200,"path":"/healthz","msg":"ok"}', 'standard')).toBe(
      '{"status":200,"path":"/healthz","msg":"ok"}'
    );
    expect(redactLogMessage('user a.b@example.com failed', 'standard')).toContain(
      'a.b@example.com'
    );
    expect(redactLogMessage('user a.b@example.com failed', 'strict')).not.toContain(
      'a.b@example.com'
    );
  });
});

describe('planSegmentAdmission', () => {
  const base = { usedBytes: 0, reservedBytes: 0, freeBytes: 10_000_000_000, quota };

  it('admits everything with plenty of room and free space', () => {
    const records = [
      record(1, { severity: 'notice' }),
      record(2),
      record(3, { severity: 'critical' })
    ];
    const plan = planSegmentAdmission({ ...base, records });
    expect(plan.admitted).toHaveLength(3);
    expect(plan.dropped).toHaveLength(0);
  });

  it('boundary 4 GB free: notice is admitted at exactly the threshold and dropped one byte below', () => {
    const records = [record(1, { severity: 'notice' })];
    expect(
      planSegmentAdmission({ ...base, records, freeBytes: 4_000_000_000 }).admitted
    ).toHaveLength(1);
    expect(
      planSegmentAdmission({ ...base, records, freeBytes: 3_999_999_999 }).dropped
    ).toHaveLength(1);
  });

  it('boundary 2.5 GB free: warning is admitted at the threshold, below it only error/critical remain', () => {
    const records = [
      record(1, { severity: 'warning' }),
      record(2),
      record(3, { severity: 'critical' })
    ];
    const at = planSegmentAdmission({ ...base, records, freeBytes: 2_500_000_000 });
    expect(at.admitted).toHaveLength(3);
    const below = planSegmentAdmission({ ...base, records, freeBytes: 2_499_999_999 });
    expect(below.admitted.map((r) => r.severity)).toEqual(['error', 'critical']);
    expect(below.dropped.map((r) => r.severity)).toEqual(['warning']);
  });

  it('stops storing content before free space would fall under the reserve, even for critical', () => {
    const records = [record(1, { severity: 'critical' })];
    const plan = planSegmentAdmission({ ...base, records, freeBytes: quota.reserveBytes + 10 });
    expect(plan.admitted).toHaveLength(0);
    expect(plan.dropped).toHaveLength(1);
  });

  it('applies soft (low severities), hard (error) and hard+spill (critical) ceilings, including open reservations', () => {
    const records = [
      record(1, { severity: 'warning' }),
      record(2, { severity: 'error' }),
      record(3, { severity: 'critical' })
    ];
    const tight = { ...quota, softBytes: 10_000, hardBytes: 20_000, spillBytes: 5_000 };
    const soft = planSegmentAdmission({ ...base, quota: tight, records, usedBytes: 10_000 });
    expect(soft.admitted.map((r) => r.severity)).toEqual(['error', 'critical']);
    const hard = planSegmentAdmission({ ...base, quota: tight, records, usedBytes: 19_900 });
    expect(hard.admitted.map((r) => r.severity)).toEqual(['critical']);
    const spillFull = planSegmentAdmission({ ...base, quota: tight, records, usedBytes: 24_900 });
    expect(spillFull.admitted).toHaveLength(0);
    const reserved = planSegmentAdmission({
      ...base,
      quota: tight,
      records,
      usedBytes: 0,
      reservedBytes: 30_000
    });
    expect(reserved.admitted).toHaveLength(0);
  });

  it('honours the operator downshift spill (52_428_800) rather than the default', () => {
    const down = readLogQuota({
      OPS_LOG_SOFT_BYTES: '536870912',
      OPS_LOG_HARD_BYTES: '1073741824',
      OPS_LOG_SPILL_BYTES: '52428800',
      OPS_LOG_SPOOL_BYTES: '52428800'
    });
    const records = [record(1, { severity: 'critical' })];
    const edge = planSegmentAdmission({
      ...base,
      quota: down,
      records,
      usedBytes: 1_073_741_824 + 52_428_800 - 100
    });
    expect(edge.admitted).toHaveLength(0);
    const inside = planSegmentAdmission({
      ...base,
      quota: down,
      records,
      usedBytes: 1_073_741_824 + 1_000
    });
    expect(inside.admitted).toHaveLength(1);
  });
});
