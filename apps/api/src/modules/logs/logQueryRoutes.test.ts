import express, { type Response as ExpressResponse } from 'express';
import { request as httpRequest } from 'node:http';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import type {
  LogQuery,
  LogQueryPage,
  LogRecord,
  LogSourceCoverage,
  LogStreamEvent
} from '../../../../../packages/contracts/src/opsLogs.js';
import { createBrokerApi } from '../../broker/brokerApp.js';
import { createOpsLogQueryRouter } from './logQueryRoutes.js';

const NOW = new Date('2026-12-01T10:00:00.000Z');
const principal = {
  ref: { kind: 'platform_staff' as const, authUid: 'admin-1', sessionRef: 'session-ref' },
  sid: 'session-1',
  deadline: new Date('2026-12-01T10:10:00.000Z')
};
const gate = {
  freeze: false,
  maintenance_on: false,
  maintenance_generation: 0n,
  session_pass_valid: false
};
const record: LogRecord = {
  id: 'a'.repeat(64),
  occurredAt: '2026-12-01T10:00:00.000Z',
  sourceId: 'nginx-access',
  unit: 'nginx.service',
  severity: 'error',
  message: 'safe fixture',
  self: false
};
const page: LogQueryPage = {
  records: [record],
  gaps: [],
  nextCursor: null,
  scanned: { from: '2026-12-01T09:00:00.000Z', to: '2026-12-01T10:00:00.000Z' },
  partial: false,
  reason: null
};
const coverage: readonly LogSourceCoverage[] = [
  {
    sourceId: 'nginx-access',
    lastIngestedAt: '2026-12-01T09:59:30.000Z',
    lagSeconds: 30,
    droppedCount: 3,
    gapCount: 1,
    partial: false,
    reason: null
  }
];
const indexedQuery: LogQuery = {
  sourceIds: ['nginx-access'],
  from: '2026-12-01T09:00:00.000Z',
  to: '2026-12-01T10:00:00.000Z',
  layer: 'indexed'
};

function setup(
  overrides: {
    flags?: Record<string, boolean>;
    authorize?: ReturnType<typeof vi.fn>;
    recheckSession?: ReturnType<typeof vi.fn>;
    queryIndexed?: ReturnType<typeof vi.fn>;
    queryTail?: ReturnType<typeof vi.fn>;
    queryCoverage?: ReturnType<typeof vi.fn>;
    querySource?: ReturnType<typeof vi.fn>;
    resolveIssue?: ReturnType<typeof vi.fn>;
    mountInBroker?: boolean;
    sessionRecheckIntervalMs?: number;
    streamTtlMs?: number;
    coverageDeadlineMs?: number;
    stallFirstLogWrite?: (response: ExpressResponse) => void;
  } = {}
) {
  const authorize =
    overrides.authorize ?? vi.fn(async () => ({ ok: true as const, principal, gate }));
  const recheckSession =
    overrides.recheckSession ?? vi.fn(async () => ({ ok: true as const, principal }));
  const queryIndexed = overrides.queryIndexed ?? vi.fn(async () => page);
  const queryTail = overrides.queryTail ?? vi.fn(async () => ({ events: [], nextCursor: null }));
  const queryCoverage = overrides.queryCoverage ?? vi.fn(async () => coverage);
  const querySource = overrides.querySource ?? vi.fn(async () => page);
  const resolveIssue = overrides.resolveIssue ?? vi.fn(async () => null);
  const flags = { read: async () => overrides.flags ?? { console_read: true, log_reader: true } };
  const logQueries = { queryIndexed, queryTail, queryCoverage, querySource, resolveIssue };
  const router = createOpsLogQueryRouter({
    authorize,
    recheckSession,
    flags,
    ...logQueries,
    now: () => NOW,
    pollIntervalMs: 2,
    sessionRecheckIntervalMs: overrides.sessionRecheckIntervalMs ?? 2,
    streamTtlMs: overrides.streamTtlMs ?? 100,
    ...(overrides.coverageDeadlineMs === undefined
      ? {}
      : { coverageDeadlineMs: overrides.coverageDeadlineMs })
  });
  const app = overrides.mountInBroker
    ? createBrokerApi({
        authorize,
        recheckSession,
        flags,
        logQueries,
        issues: { list: async () => ({ issues: [], nextCursor: null }), detail: async () => null },
        workflow: {
          transition: async () => false,
          assign: async () => false,
          comment: async () => false
        },
        monitoring: {
          getOverview: async () => ({}),
          getInfrastructureHistory: async () => ({}),
          acknowledgeIncident: async () => ({})
        },
        realtime: { read: async () => ({}) },
        zalo: {
          getZaloLink: async () => ({}),
          createZaloLinkCode: async () => ({}),
          disableZaloLink: async () => undefined
        },
        identities: { upsert: async () => undefined }
      })
    : express();
  if (!overrides.mountInBroker) {
    if (overrides.stallFirstLogWrite) {
      app.use((_request, response, next) => {
        const originalWrite = response.write.bind(response);
        let stalled = false;
        Object.defineProperty(response, 'write', {
          configurable: true,
          value: (chunk: string | Uint8Array) => {
            const frame = Buffer.from(chunk).toString('utf8');
            if (!stalled && frame.includes('event: log')) {
              stalled = true;
              overrides.stallFirstLogWrite?.(response);
              return false;
            }
            return originalWrite(chunk);
          }
        });
        next();
      });
    }
    app.use('/broker/v1/logs', router);
  }
  return { app, authorize, recheckSession, queryIndexed, queryTail, queryCoverage, querySource, resolveIssue };
}

describe('broker log query routes', () => {
  it('authorizes source coverage before the bounded query and returns no-store metrics', async () => {
    const state = setup();
    const response = await request(state.app).get('/broker/v1/logs/coverage');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(coverage);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(state.authorize).toHaveBeenCalledWith(expect.anything(), {
      mutation: false,
      maxBodyBytes: 65_536
    });
    expect(state.queryCoverage).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it('returns a bounded timeout and aborts coverage work that exceeds its deadline', async () => {
    let signal: AbortSignal | undefined;
    const queryCoverage = vi.fn((activeSignal: AbortSignal) => {
      signal = activeSignal;
      return new Promise<readonly LogSourceCoverage[]>(() => undefined);
    });
    const state = setup({ queryCoverage, coverageDeadlineMs: 5 });
    const response = await request(state.app).get('/broker/v1/logs/coverage');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('LOG_COVERAGE_TIMEOUT');
    expect(signal?.aborted).toBe(true);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('does not query source coverage when the broker denies the principal', async () => {
    const queryCoverage = vi.fn(async () => coverage);
    const state = setup({
      authorize: vi.fn(async () => ({
        ok: false as const,
        status: 403 as const,
        code: 'NOT_ADMIN'
      })),
      queryCoverage
    });
    const response = await request(state.app).get('/broker/v1/logs/coverage');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('NOT_ADMIN');
    expect(queryCoverage).not.toHaveBeenCalled();
  });

  it('mounts the exact log routes on the broker listener', async () => {
    const state = setup({ mountInBroker: true });
    const response = await request(state.app).post('/broker/v1/logs/query').send(indexedQuery);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(page);
    expect(state.queryIndexed).toHaveBeenCalledTimes(1);
  });

  it('authorizes indexed POST as a read and returns the bounded page', async () => {
    const state = setup();
    const response = await request(state.app).post('/broker/v1/logs/query').send(indexedQuery);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(page);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(state.authorize).toHaveBeenCalledWith(expect.anything(), {
      mutation: false,
      maxBodyBytes: 65_536
    });
    expect(state.queryIndexed).toHaveBeenCalledWith(indexedQuery, expect.any(AbortSignal));
  });

  it('rejects unknown body fields and over-wide indexed windows before querying', async () => {
    const state = setup();
    const unknown = await request(state.app)
      .post('/broker/v1/logs/query')
      .send({ ...indexedQuery, path: '/etc/passwd' });
    const wide = await request(state.app)
      .post('/broker/v1/logs/query')
      .send({ ...indexedQuery, from: '2026-10-31T09:00:00.000Z' });

    expect(unknown.status).toBe(400);
    expect(wide.status).toBe(400);
    expect(state.queryIndexed).not.toHaveBeenCalled();
  });

  it('keeps logs unavailable when either read flag is off', async () => {
    const state = setup({ flags: { console_read: true, log_reader: false } });
    const response = await request(state.app).post('/broker/v1/logs/query').send(indexedQuery);

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('FEATURE_DISABLED');
    expect(state.queryIndexed).not.toHaveBeenCalled();
  });

  it('resolves issue timeline scope and time on the broker before querying', async () => {
    const issueId = '3f2b8c1e-5a7d-4e90-8c11-0a1b2c3d4e5f';
    const state = setup({
      resolveIssue: vi.fn(async () => ({ occurredAt: NOW.toISOString(), requestId: 'REQ_issue-1' }))
    });
    const response = await request(state.app)
      .post('/broker/v1/logs/query')
      .send({ ...indexedQuery, issueId, sourceIds: ['client-chosen-source'] });

    expect(response.status).toBe(200);
    expect(state.queryIndexed).toHaveBeenCalledWith(
      {
        ...indexedQuery,
        sourceIds: ['client-chosen-source'],
        from: '2026-12-01T09:58:00.000Z',
        to: '2026-12-01T10:02:00.000Z',
        requestId: 'REQ_issue-1',
        issueId
      },
      expect.any(AbortSignal)
    );
    expect(state.resolveIssue).toHaveBeenCalledWith(issueId, expect.any(AbortSignal));
  });

  it('passes a live source query only after admin authorization and aborts it on client close', async () => {
    let onAbort: (() => void) | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const state = setup({
      querySource: vi.fn(
        (input: { signal: AbortSignal }) =>
          new Promise<LogQueryPage>((_resolve, reject) => {
            onAbort = () => reject(new Error('reader cancelled'));
            input.signal.addEventListener('abort', onAbort, { once: true });
            started();
          })
      )
    });
    const server = state.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const outgoing = httpRequest({
      hostname: '127.0.0.1',
      port: address.port,
      path: '/broker/v1/logs/query',
      method: 'POST',
      headers: { 'content-type': 'application/json' }
    });
    const disconnected = new Promise<void>((resolve) => outgoing.once('error', () => resolve()));
    outgoing.end(JSON.stringify({ ...indexedQuery, layer: 'source' }));

    try {
      await startedPromise;
      outgoing.destroy();
      await disconnected;
      await vi.waitFor(() => expect(onAbort).toBeTypeOf('function'));
      await vi.waitFor(() =>
        expect(state.querySource.mock.calls[0]?.[0].signal.aborted).toBe(true)
      );
    } finally {
      onAbort?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('freshly authorizes tail at open, streams data, and ends it when the session is revoked', async () => {
    let rechecks = 0;
    const event: LogStreamEvent = { type: 'log', record, cursor: 'tail-cursor' };
    const state = setup({
      recheckSession: vi.fn(async () => {
        rechecks += 1;
        return rechecks === 1
          ? { ok: true as const, principal }
          : { ok: false as const, status: 403 as const, code: 'NOT_ADMIN' };
      }),
      queryTail: vi.fn(async () => ({ events: [event], nextCursor: 'tail-cursor' }))
    });
    const response = await request(state.app)
      .get('/broker/v1/logs/tail?sourceId=nginx-access')
      .buffer(true)
      .parse((res, callback) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => callback(null, body));
      })
      .then((response) => response);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-accel-buffering']).toBe('no');
    expect(response.body).toContain('event: log');
    expect(response.body).toContain('event: control');
    expect(state.authorize).toHaveBeenCalledWith(expect.anything(), {
      mutation: false,
      fresh: true,
      maxBodyBytes: 65_536
    });
    expect(state.authorize).toHaveBeenCalledTimes(1);
    expect(state.recheckSession).toHaveBeenCalled();
  });

  it('rechecks and aborts a revoked tail while a page write is backpressured', async () => {
    const firstEvent: LogStreamEvent = { type: 'log', record, cursor: 'tail-cursor-1' };
    const queuedEvent: LogStreamEvent = { type: 'log', record, cursor: 'tail-cursor-2' };
    let blocked = false;
    let stalledResponse: ExpressResponse | undefined;
    let releaseStall!: () => void;
    const stalled = new Promise<void>((resolve) => (releaseStall = resolve));
    let rechecksWhileBlocked = 0;
    let rechecks = 0;
    const state = setup({
      sessionRecheckIntervalMs: 20,
      streamTtlMs: 400,
      stallFirstLogWrite: (response) => {
        blocked = true;
        stalledResponse = response;
        releaseStall();
      },
      recheckSession: vi.fn(async () => {
        rechecks += 1;
        if (blocked) {
          rechecksWhileBlocked += 1;
          return { ok: false as const, status: 403 as const, code: 'NOT_ADMIN' };
        }
        return { ok: true as const, principal };
      }),
      queryTail: vi.fn(async () => ({
        events: [firstEvent, queuedEvent],
        nextCursor: 'tail-cursor-2'
      }))
    });
    const responsePromise = request(state.app)
      .get('/broker/v1/logs/tail?sourceId=nginx-access')
      .buffer(true)
      .parse((res, callback) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => callback(null, body));
      })
      .then((response) => response);

    await stalled;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const checksDuringBackpressure = rechecksWhileBlocked;
    blocked = false;
    stalledResponse?.emit('drain');
    const response = await responsePromise;

    expect(checksDuringBackpressure).toBeGreaterThan(0);
    expect(rechecks).toBeGreaterThan(0);
    expect(state.queryTail).toHaveBeenCalledTimes(1);
    expect(state.queryTail.mock.calls[0]?.[1].aborted).toBe(true);
    expect(response.body).not.toContain('tail-cursor-2');
  });

  it('enforces tail TTL and stops a queued page while its write is backpressured', async () => {
    const firstEvent: LogStreamEvent = { type: 'log', record, cursor: 'ttl-cursor-1' };
    const queuedEvent: LogStreamEvent = { type: 'log', record, cursor: 'ttl-cursor-2' };
    let blocked = false;
    let stalledResponse: ExpressResponse | undefined;
    let releaseStall!: () => void;
    const stalled = new Promise<void>((resolve) => (releaseStall = resolve));
    let rechecksWhileBlocked = 0;
    const state = setup({
      sessionRecheckIntervalMs: 20,
      streamTtlMs: 60,
      stallFirstLogWrite: (response) => {
        blocked = true;
        stalledResponse = response;
        releaseStall();
      },
      recheckSession: vi.fn(async () => {
        if (blocked) rechecksWhileBlocked += 1;
        return { ok: true as const, principal };
      }),
      queryTail: vi.fn(async () => ({
        events: [firstEvent, queuedEvent],
        nextCursor: 'ttl-cursor-2'
      }))
    });
    const responsePromise = request(state.app)
      .get('/broker/v1/logs/tail?sourceId=nginx-access')
      .buffer(true)
      .parse((res, callback) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => callback(null, body));
      })
      .then((response) => response);

    await stalled;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const abortedBeforeDrain = state.queryTail.mock.calls[0]?.[1].aborted;
    const checksDuringBackpressure = rechecksWhileBlocked;
    blocked = false;
    stalledResponse?.emit('drain');
    const response = await responsePromise;

    expect(abortedBeforeDrain).toBe(true);
    expect(checksDuringBackpressure).toBeGreaterThan(0);
    expect(state.queryTail).toHaveBeenCalledTimes(1);
    expect(response.body).not.toContain('ttl-cursor-2');
  });

  it('does not expose tail to a denied principal', async () => {
    const state = setup({
      authorize: vi.fn(async () => ({
        ok: false as const,
        status: 403 as const,
        code: 'NOT_ADMIN'
      }))
    });
    const response = await request(state.app).get('/broker/v1/logs/tail?sourceId=nginx-access');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('NOT_ADMIN');
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(state.queryTail).not.toHaveBeenCalled();
  });
});
