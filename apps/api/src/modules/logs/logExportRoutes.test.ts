import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import type { LogQuery, LogQueryPage } from '../../../../../packages/contracts/src/opsLogs.js';
import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';
import {
  createExportOpsCsv,
  createOpsCsvExportRouter,
  escapeCsvCell,
  OPS_EXPORT_MAX_BYTES,
  type OpsExportFilter
} from './logExportRoutes.js';

const principal: OpsPrincipalRef = {
  kind: 'platform_staff',
  authUid: 'staff-1',
  sessionRef: 'a'.repeat(64)
};

function logPage(records: LogQueryPage['records'], nextCursor: string | null): LogQueryPage {
  return {
    records,
    gaps: [],
    nextCursor,
    scanned: { from: '2026-12-10T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' },
    partial: nextCursor !== null,
    reason: nextCursor === null ? null : 'limit'
  };
}

function dependencies(overrides: Record<string, unknown> = {}) {
  const first = {
    id: '1'.repeat(64),
    occurredAt: '2026-12-10T01:00:00.000Z',
    sourceId: 'api',
    unit: 'ops-api',
    severity: 'error' as const,
    message: 'safe, "quoted" message',
    requestId: 'REQ_1',
    release: 'build-1',
    self: false
  };
  const second = { ...first, id: '2'.repeat(64), occurredAt: '2026-12-10T02:00:00.000Z' };
  const queryIndexed = vi.fn(async (query: LogQuery) =>
    query.after ? logPage([second], null) : logPage([first], 'cursor-1')
  );
  const issue = {
    id: '3f2b8c1e-5a7d-4e90-8c11-0a1b2c3d4e5f',
    fingerprint: 'f'.repeat(64),
    title: 'safe issue',
    errorCode: 'E_SAFE',
    source: 'api',
    severity: 'high' as const,
    status: 'open',
    firstSeenAt: '2026-12-10T01:00:00.000Z',
    lastSeenAt: '2026-12-10T02:00:00.000Z',
    occurrenceCount: 2,
    affectedUserCount: 1
  };
  const listIssues = vi.fn(async () => ({ issues: [issue], nextCursor: null }));
  const append = vi.fn(async () => ({ id: 'audit-1', entryHash: 'h'.repeat(64) }));
  return {
    queryIndexed,
    listIssues,
    append,
    exporter: createExportOpsCsv({
      flags: { read: async () => ({ console_read: true, log_export: true }) },
      queryIndexed,
      listIssues,
      audit: { append },
      recheckSession: async (value) => ({ ok: true as const, principal: value }),
      recheckIntervalMs: 5,
      ...overrides
    } as never)
  };
}

const logsFilter: OpsExportFilter = {
  kind: 'logs',
  query: {
    sourceIds: ['api'],
    from: '2026-12-10T00:00:00.000Z',
    to: '2026-12-11T00:00:00.000Z',
    layer: 'indexed'
  }
};

describe('Ops CSV exports', () => {
  it('neutralizes formulas and applies RFC CSV quoting', () => {
    expect(escapeCsvCell(' =1+1')).toContain("'");
    expect(escapeCsvCell('a,"b"\nc')).toBe('"a,""b""\nc"');
    for (const value of ['\t=1+1', '\r=1+1', '\n=1+1', '  @SUM(A1:A2)', '\u0001-1']) {
      expect(escapeCsvCell(value)).toContain("'");
    }
  });

  it('exports the same indexed records across cursor pages and audits the actor, digest and count before streaming', async () => {
    const deps = dependencies();
    const result = await deps.exporter({ kind: 'logs', principal, filter: logsFilter, signal: new AbortController().signal });
    expect(deps.queryIndexed).toHaveBeenCalledTimes(2);
    expect(deps.queryIndexed.mock.calls.map(([query]) => query.layer)).toEqual(['indexed', 'indexed']);
    expect(deps.append).toHaveBeenCalledTimes(1);
    expect(deps.append.mock.calls[0]?.[0]).toMatchObject({
      actor: principal,
      action: 'logs.export',
      subjectType: 'log_export',
      metadata: { rowCount: 0, result: 'started', filterDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) }
    });
    const csv = Buffer.concat(await Array.fromAsync(result.content)).toString('utf8');
    expect(csv).toContain('safe, ""quoted"" message');
    expect(csv).toContain('REQ_1');
    expect(csv).toContain('ops-api');
    expect(deps.append).toHaveBeenCalledTimes(2);
    expect(deps.append.mock.calls[1]?.[0]).toMatchObject({ metadata: { rowCount: 2, result: 'completed' } });
  });

  it('exports only issue summaries, never detail events or stack fields', async () => {
    const deps = dependencies();
    const filter: OpsExportFilter = {
      kind: 'issues',
      query: { from: '2026-12-10T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z', status: 'open' }
    };
    const result = await deps.exporter({ kind: 'issues', principal, filter, signal: new AbortController().signal });
    const csv = Buffer.concat(await Array.fromAsync(result.content)).toString('utf8');
    expect(csv).toContain('safe issue');
    expect(csv).toContain('E_SAFE');
    expect(csv).not.toMatch(/stack|userReference|componentStack/iu);
    expect(deps.listIssues).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));
  });

  it('rejects source-tier, disabled flag and audit failure before exposing a stream', async () => {
    const source = dependencies();
    const sourceFilter: OpsExportFilter = {
      kind: 'logs', query: { ...logsFilter.query, layer: 'source' }
    };
    await expect(source.exporter({ kind: 'logs', principal, filter: sourceFilter, signal: new AbortController().signal })).rejects.toMatchObject({ status: 403 });
    expect(source.queryIndexed).not.toHaveBeenCalled();

    const disabled = dependencies({ flags: { read: async () => ({ console_read: true, log_export: false }) } });
    await expect(disabled.exporter({ kind: 'logs', principal, filter: logsFilter, signal: new AbortController().signal })).rejects.toMatchObject({ status: 404 });
    expect(disabled.queryIndexed).not.toHaveBeenCalled();

    const auditFailure = dependencies({ audit: { append: vi.fn(async () => { throw new Error('audit offline'); }) } });
    await expect(auditFailure.exporter({ kind: 'logs', principal, filter: logsFilter, signal: new AbortController().signal })).rejects.toThrow('audit offline');
  });

  it('rejects an export that exceeds either the row cap or the two MiB output cap before audit', async () => {
    const row = {
      id: '4'.repeat(64), occurredAt: '2026-12-10T01:00:00.000Z', sourceId: 'api', unit: 'ops-api',
      severity: 'error' as const, message: 'x', self: false
    };
    const rows = dependencies({ queryIndexed: vi.fn(async (query: LogQuery) => {
      const pageNumber = query.after ? Number(query.after) : 0;
      return logPage(Array.from({ length: 500 }, (_unused, index) => ({ ...row, id: String(pageNumber * 500 + index).padStart(64, '0') })),
        pageNumber < 9 ? String(pageNumber + 1) : 'more');
    }) });
    await expect(rows.exporter({ kind: 'logs', principal, filter: logsFilter, signal: new AbortController().signal })).rejects.toMatchObject({ status: 413, code: 'EXPORT_ROW_LIMIT' });
    expect(rows.append.mock.calls.map(([entry]) => entry.metadata.result)).toEqual(['started', 'failed']);

    const oversized = dependencies({ queryIndexed: vi.fn(async () => logPage([{ ...row, message: 'x'.repeat(OPS_EXPORT_MAX_BYTES) }], null)) });
    await expect(oversized.exporter({ kind: 'logs', principal, filter: logsFilter, signal: new AbortController().signal })).rejects.toMatchObject({ status: 413, code: 'EXPORT_BYTE_LIMIT' });
    expect(oversized.append.mock.calls.map(([entry]) => entry.metadata.result)).toEqual(['started', 'failed']);
  });

  it('records cancellation when the client aborts before the stream completes', async () => {
    const deps = dependencies();
    const controller = new AbortController();
    const result = await deps.exporter({ kind: 'logs', principal, filter: logsFilter, signal: controller.signal });
    const iterator = result.content[Symbol.asyncIterator]();
    await iterator.next();
    controller.abort();
    await iterator.return?.();
    expect(deps.append.mock.calls.at(-1)?.[0]).toMatchObject({ metadata: { result: 'cancelled', rowCount: 2 } });
  });

  it('rechecks the session and export flags after preparation and before returning CSV bytes', async () => {
    const brokerPrincipal = {
      ref: principal,
      sid: 'session-1',
      deadline: new Date('2026-12-11T11:00:00.000Z')
    };
    const gate = { freeze: false, maintenance_on: false, maintenance_generation: 0n, session_pass_valid: false };
    let resolveIssues!: (value: { issues: readonly unknown[]; nextCursor: string | null }) => void;
    let exportEnabled = true;
    const flags = { read: vi.fn(async () => ({ console_read: true, log_export: exportEnabled })) };
    const append = vi.fn(async () => ({ id: 'audit-1', entryHash: 'h'.repeat(64) }));
    const listIssues = vi.fn(() => new Promise<{ issues: readonly unknown[]; nextCursor: string | null }>((resolve) => {
      resolveIssues = resolve;
    }));
    const exportCsv = createExportOpsCsv({
      flags,
      queryIndexed: async () => logPage([], null),
      listIssues: listIssues as never,
      audit: { append },
      now: () => new Date('2026-12-11T10:00:00.000Z')
    });
    const recheckSession = vi.fn(async (value) => ({ ok: true as const, principal: value }));
    const routers = createOpsCsvExportRouter({
      authorize: vi.fn(async () => ({ ok: true as const, principal: brokerPrincipal, gate })),
      recheckSession,
      flags,
      exportCsv,
      now: () => new Date('2026-12-11T10:00:00.000Z'),
      recheckIntervalMs: 10_000
    });
    const app = express().use('/broker/v1/issues', routers.issues);
    const responsePromise = request(app)
      .post('/broker/v1/issues/export')
      .send({ kind: 'issues', query: { from: '2026-12-10T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' } })
      .then((response) => response);

    await vi.waitFor(() => expect(listIssues).toHaveBeenCalledTimes(1));
    exportEnabled = false;
    resolveIssues({ issues: [], nextCursor: null });
    const response = await responsePromise;

    expect(response.status).toBe(404);
    expect(response.text).not.toContain('row_type,id,fingerprint');
    expect(recheckSession).toHaveBeenCalledTimes(1);
    expect(append.mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'issues.export.result',
      metadata: { result: 'cancelled' }
    });
  });

  it('cancels issue preparation on its deadline and audits the interrupted export', async () => {
    const brokerPrincipal = {
      ref: principal,
      sid: 'session-1',
      deadline: new Date('2026-12-11T11:00:00.000Z')
    };
    const gate = { freeze: false, maintenance_on: false, maintenance_generation: 0n, session_pass_valid: false };
    const flags = { read: vi.fn(async () => ({ console_read: true, log_export: true })) };
    const append = vi.fn(async () => ({ id: 'audit-1', entryHash: 'h'.repeat(64) }));
    const listIssues = vi.fn(async (input: { signal?: AbortSignal; timeoutMs?: number }) => {
      await new Promise<never>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('query cancelled')), { once: true });
      });
      return { issues: [], nextCursor: null };
    });
    const exportCsv = createExportOpsCsv({
      flags,
      queryIndexed: async () => logPage([], null),
      listIssues: listIssues as never,
      audit: { append },
      now: () => new Date('2026-12-11T10:00:00.000Z')
    });
    const recheckSession = vi.fn(async (value) => ({ ok: true as const, principal: value }));
    const routers = createOpsCsvExportRouter({
      authorize: vi.fn(async () => ({ ok: true as const, principal: brokerPrincipal, gate })),
      recheckSession,
      flags,
      exportCsv,
      now: () => new Date('2026-12-11T10:00:00.000Z'),
      exportTimeoutMs: 50
    });
    const app = express().use('/broker/v1/issues', routers.issues);
    const startedAt = Date.now();
    const response = await request(app)
      .post('/broker/v1/issues/export')
      .send({ kind: 'issues', query: { from: '2026-12-10T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' } });

    expect(response.status).toBe(504);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(listIssues.mock.calls[0]?.[0]).toMatchObject({
      signal: expect.any(AbortSignal),
      timeoutMs: expect.any(Number)
    });
    expect(append.mock.calls.map(([entry]) => entry.metadata.result)).toEqual(['started', 'cancelled']);
    expect(recheckSession).not.toHaveBeenCalled();
  });
});
