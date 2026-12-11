import { createHash, randomUUID } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';

import type { LogGap, LogQuery, LogQueryPage, LogRecord } from '../../../../../packages/contracts/src/opsLogs.js';
import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';
import { HAS_CONTROL_CHARS } from '../../logagent/redact.js';
import type { IssueInboxFilter } from '../issues/postgresIssueInbox.js';
import type { BrokerAuthorizer, BrokerSessionRecheck } from '../../broker/platformAuthorizer.js';

export const OPS_EXPORT_MAX_ROWS = 5_000;
export const OPS_EXPORT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_EXPORT_MS = 60_000;
const MAX_RECHECK_INTERVAL_MS = 10_000;
const CSV_COLUMNS = [
  'row_type', 'id', 'fingerprint', 'occurred_at', 'source_id', 'unit', 'severity', 'message', 'request_id',
  'release', 'self', 'status', 'error_code', 'first_seen_at', 'last_seen_at', 'occurrence_count',
  'affected_user_count', 'gap_count', 'gap_reason'
];
const UTC = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u)
  .refine((value) => Number.isFinite(Date.parse(value)));
const logQuerySchema = z.object({
  sourceIds: z.array(z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u)).min(1).max(8),
  from: UTC,
  to: UTC,
  term: z.string().max(200).optional(),
  requestId: z.string().max(128).optional(),
  issueId: z.string().uuid().optional(),
  layer: z.literal('indexed')
}).strict();
const issueQuerySchema = z.object({
  from: UTC,
  to: UTC,
  status: z.string().max(80).optional(),
  source: z.string().max(128).optional(),
  severity: z.string().max(80).optional(),
  release: z.string().max(256).optional(),
  route: z.string().max(512).optional(),
  requestId: z.string().max(128).optional(),
  q: z.string().max(100).optional()
}).strict();

export type OpsExportFilter =
  | { kind: 'logs'; query: LogQuery }
  | { kind: 'issues'; query: { from: string; to: string; status?: string; source?: string; severity?: string; release?: string; route?: string; requestId?: string; q?: string } };

export class OpsCsvExportError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 413 | 503, readonly code: string) {
    super(code);
    this.name = 'OpsCsvExportError';
  }
}

type AuditAppender = {
  append(input: {
    actor: OpsPrincipalRef;
    action: string;
    subjectType: string;
    subjectId: string;
    requestId?: string;
    metadata: Record<string, unknown>;
  }): Promise<unknown>;
};

export type OpsCsvExportDependencies = {
  flags: { read(): Promise<Record<string, boolean>> };
  queryIndexed(query: LogQuery, signal: AbortSignal): Promise<LogQueryPage>;
  listIssues(input: {
    limit: number;
    cursor?: string;
    filter?: IssueInboxFilter;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<{ issues: readonly unknown[]; nextCursor: string | null }>;
  audit: AuditAppender;
  now?: () => Date;
  exportId?: () => string;
};

export type ExportOpsCsvInput = {
  kind: 'issues' | 'logs';
  principal: OpsPrincipalRef;
  filter: OpsExportFilter;
  signal: AbortSignal;
  requestId?: string;
  /** Monotonic deadline supplied by the route; direct callers default to the export maximum. */
  deadlineAt?: number;
};

export type ExportOpsCsvResult = {
  mime: 'text/csv; charset=utf-8';
  content: AsyncIterable<Buffer>;
  exportId: string;
};

function csvQuoted(value: string): string {
  const escaped = value.replace(/"/gu, '""');
  return /[",\r\n]/u.test(value) ? `"${escaped}"` : escaped;
}

/** Spreadsheet-safe RFC 4180 cell escaping, including formulas preceded by whitespace/control chars. */
export function escapeCsvCell(value: string): string {
  let offset = 0;
  while (offset < value.length) {
    const code = value.charCodeAt(offset);
    const character = value[offset] ?? '';
    if (/\s/u.test(character) || code <= 0x1f || code === 0x7f || code === 0xfeff) offset += 1;
    else break;
  }
  const leading = value.slice(offset);
  const formula = /^[=+\-@]/u.test(leading);
  return csvQuoted(formula ? `'${value}` : value);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function digest(filter: OpsExportFilter): string {
  return createHash('sha256').update(JSON.stringify(canonical(filter))).digest('hex');
}

function csvLine(values: readonly unknown[]): Buffer {
  const text = `${values.map((value) => escapeCsvCell(value == null ? '' : String(value))).join(',')}\r\n`;
  return Buffer.from(text, 'utf8');
}

function logValues(record: LogRecord): readonly unknown[] {
  return ['log', record.id, '', record.occurredAt, record.sourceId, record.unit, record.severity, record.message,
    record.requestId ?? '', record.release ?? '', record.self, '', '', '', '', '', '', '', ''];
}

function gapValues(gap: LogGap): readonly unknown[] {
  return ['gap', '', '', gap.observedAt, gap.sourceId, '', '', '', '', '', '', '', '', '', '', '', '', gap.count ?? '', gap.reason];
}

function issueValues(value: unknown): readonly unknown[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OpsCsvExportError(503, 'ISSUE_EXPORT_UNAVAILABLE');
  const issue = value as Record<string, unknown>;
  const requiredStrings = ['id', 'fingerprint', 'title', 'source', 'severity', 'status', 'firstSeenAt', 'lastSeenAt'];
  if (!requiredStrings.every((key) => typeof issue[key] === 'string') ||
    !Number.isFinite(Number(issue.occurrenceCount)) || !Number.isFinite(Number(issue.affectedUserCount)) ||
    (issue.errorCode !== null && issue.errorCode !== undefined && typeof issue.errorCode !== 'string')) {
    throw new OpsCsvExportError(503, 'ISSUE_EXPORT_UNAVAILABLE');
  }
  return ['issue', issue.id, issue.fingerprint, issue.lastSeenAt, issue.source, '', issue.severity, issue.title,
    '', '', '', issue.status, issue.errorCode ?? '', issue.firstSeenAt, issue.lastSeenAt, Number(issue.occurrenceCount),
    Number(issue.affectedUserCount), '', ''];
}

function issueFilter(query: Extract<OpsExportFilter, { kind: 'issues' }>['query']): IssueInboxFilter {
  return {
    from: new Date(query.from),
    to: new Date(query.to),
    ...(query.status === undefined ? {} : { status: [query.status] }),
    ...(query.source === undefined ? {} : { source: [query.source] }),
    ...(query.severity === undefined ? {} : { severity: [query.severity] }),
    ...(query.release === undefined ? {} : { release: query.release }),
    ...(query.route === undefined ? {} : { route: query.route }),
    ...(query.requestId === undefined ? {} : { requestId: query.requestId }),
    ...(query.q === undefined ? {} : { q: query.q })
  };
}

function validateFilter(input: ExportOpsCsvInput, currentTime: Date): OpsExportFilter {
  if (input.kind !== input.filter.kind) throw new OpsCsvExportError(400, 'INVALID_REQUEST');
  if (input.kind === 'logs') {
    const parsed = logQuerySchema.safeParse(input.filter.query);
    if (!parsed.success || new Set(parsed.data.sourceIds).size !== parsed.data.sourceIds.length ||
      (parsed.data.term !== undefined && HAS_CONTROL_CHARS.test(parsed.data.term)) ||
      (parsed.data.requestId !== undefined && HAS_CONTROL_CHARS.test(parsed.data.requestId))) {
      // A source-level reader can reveal host and authentication details; exports are indexed only.
      if ((input.filter as { query?: { layer?: unknown } }).query?.layer === 'source') {
        throw new OpsCsvExportError(403, 'LOG_EXPORT_INDEXED_ONLY');
      }
      throw new OpsCsvExportError(400, 'INVALID_REQUEST');
    }
    const from = Date.parse(parsed.data.from);
    const to = Date.parse(parsed.data.to);
    if (to <= from || to - from > 30 * 24 * 60 * 60 * 1_000 || from < currentTime.getTime() - 30 * 24 * 60 * 60 * 1_000 || to > currentTime.getTime() + 60_000) {
      throw new OpsCsvExportError(400, 'INVALID_REQUEST');
    }
    return {
      kind: 'logs',
      query: {
        sourceIds: parsed.data.sourceIds,
        from: parsed.data.from,
        to: parsed.data.to,
        layer: 'indexed',
        ...(parsed.data.term === undefined ? {} : { term: parsed.data.term }),
        ...(parsed.data.requestId === undefined ? {} : { requestId: parsed.data.requestId }),
        ...(parsed.data.issueId === undefined ? {} : { issueId: parsed.data.issueId })
      }
    };
  }
  const parsed = issueQuerySchema.safeParse(input.filter.query);
  if (!parsed.success || Date.parse(parsed.data.to) <= Date.parse(parsed.data.from) || Date.parse(parsed.data.to) - Date.parse(parsed.data.from) > 30 * 24 * 60 * 60 * 1_000 || Date.parse(parsed.data.from) < currentTime.getTime() - 30 * 24 * 60 * 60 * 1_000 || Date.parse(parsed.data.to) > currentTime.getTime() + 60_000) {
    throw new OpsCsvExportError(400, 'INVALID_REQUEST');
  }
  return {
    kind: 'issues',
    query: {
      from: parsed.data.from,
      to: parsed.data.to,
      ...(parsed.data.status === undefined ? {} : { status: parsed.data.status }),
      ...(parsed.data.source === undefined ? {} : { source: parsed.data.source }),
      ...(parsed.data.severity === undefined ? {} : { severity: parsed.data.severity }),
      ...(parsed.data.release === undefined ? {} : { release: parsed.data.release }),
      ...(parsed.data.route === undefined ? {} : { route: parsed.data.route }),
      ...(parsed.data.requestId === undefined ? {} : { requestId: parsed.data.requestId }),
      ...(parsed.data.q === undefined ? {} : { q: parsed.data.q })
    }
  };
}

export function createExportOpsCsv(deps: OpsCsvExportDependencies): (input: ExportOpsCsvInput) => Promise<ExportOpsCsvResult> {
  const now = deps.now ?? (() => new Date());
  return async function exportOpsCsv(input): Promise<ExportOpsCsvResult> {
    input.signal.throwIfAborted();
    const filter = validateFilter(input, now());
    let flags: Record<string, boolean>;
    try {
      flags = await deps.flags.read();
    } catch {
      throw new OpsCsvExportError(503, 'FLAGS_UNAVAILABLE');
    }
    if (flags.console_read !== true || flags.log_export !== true) throw new OpsCsvExportError(404, 'FEATURE_DISABLED');

    const chunks: Buffer[] = [csvLine(CSV_COLUMNS)];
    let byteCount = chunks[0]!.length;
    let rowCount = 0;
    const addRow = (values: readonly unknown[]) => {
      if (rowCount >= OPS_EXPORT_MAX_ROWS) throw new OpsCsvExportError(413, 'EXPORT_ROW_LIMIT');
      const chunk = csvLine(values);
      if (byteCount + chunk.length > OPS_EXPORT_MAX_BYTES) throw new OpsCsvExportError(413, 'EXPORT_BYTE_LIMIT');
      chunks.push(chunk);
      byteCount += chunk.length;
      rowCount += 1;
    };

    const exportId = (deps.exportId ?? randomUUID)();
    const filterDigest = digest(filter);
    const deadlineAt = input.deadlineAt ?? performance.now() + MAX_EXPORT_MS;
    // Start audit precedes data preparation so even a query cancelled by the deadline has an audit chain.
    await deps.audit.append({
      actor: input.principal,
      action: input.kind === 'logs' ? 'logs.export' : 'issues.export',
      subjectType: 'log_export',
      subjectId: exportId,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      metadata: { kind: input.kind, filterDigest, rowCount, byteCount, result: 'started' }
    });

    try {
      if (filter.kind === 'logs') {
        let after: string | undefined;
        const seenCursors = new Set<string>();
        for (;;) {
          input.signal.throwIfAborted();
          const page = await deps.queryIndexed({ ...filter.query, limit: 500, ...(after ? { after } : {}) }, input.signal);
          const rows: Array<{ at: string; values: readonly unknown[] }> = [
            ...page.records.map((record) => ({ at: record.occurredAt, values: logValues(record) })),
            ...page.gaps.map((gap) => ({ at: gap.observedAt, values: gapValues(gap) }))
          ].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
          for (const row of rows) addRow(row.values);
          if (!page.nextCursor) {
            if (page.partial) throw new OpsCsvExportError(503, 'LOG_EXPORT_INCOMPLETE');
            break;
          }
          if (seenCursors.has(page.nextCursor)) throw new OpsCsvExportError(503, 'LOG_EXPORT_INCOMPLETE');
          seenCursors.add(page.nextCursor);
          if (rowCount >= OPS_EXPORT_MAX_ROWS) throw new OpsCsvExportError(413, 'EXPORT_ROW_LIMIT');
          after = page.nextCursor;
        }
      } else {
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        for (;;) {
          input.signal.throwIfAborted();
          const remainingMs = deadlineAt - performance.now();
          if (remainingMs <= 0) throw new OpsCsvExportError(503, 'EXPORT_TIMEOUT');
          const page = await deps.listIssues({
            limit: 100,
            ...(cursor ? { cursor } : {}),
            filter: issueFilter(filter.query),
            signal: input.signal,
            timeoutMs: Math.max(1, Math.floor(remainingMs))
          });
          for (const issue of page.issues) addRow(issueValues(issue));
          if (!page.nextCursor) break;
          if (seenCursors.has(page.nextCursor)) throw new OpsCsvExportError(503, 'ISSUE_EXPORT_INCOMPLETE');
          seenCursors.add(page.nextCursor);
          if (rowCount >= OPS_EXPORT_MAX_ROWS) throw new OpsCsvExportError(413, 'EXPORT_ROW_LIMIT');
          cursor = page.nextCursor;
        }
      }
    } catch (error) {
      await deps.audit.append({
        actor: input.principal,
        action: input.kind === 'logs' ? 'logs.export.result' : 'issues.export.result',
        subjectType: 'log_export',
        subjectId: exportId,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        metadata: {
          kind: input.kind,
          filterDigest,
          rowCount,
          byteCount,
          result: input.signal.aborted ? 'cancelled' : 'failed',
          completedAt: now().toISOString()
        }
      });
      throw error;
    }

    const body = Buffer.concat(chunks, byteCount);
    const chunkSize = 16 * 1024;
    const content: AsyncIterable<Buffer> = {
      async *[Symbol.asyncIterator]() {
        let result: 'completed' | 'cancelled' = 'completed';
        try {
          for (let offset = 0; offset < body.length; offset += chunkSize) {
            if (input.signal.aborted) {
              result = 'cancelled';
              break;
            }
            yield body.subarray(offset, Math.min(body.length, offset + chunkSize));
          }
        } finally {
          if (input.signal.aborted) result = 'cancelled';
          await deps.audit.append({
            actor: input.principal,
            action: input.kind === 'logs' ? 'logs.export.result' : 'issues.export.result',
            subjectType: 'log_export',
            subjectId: exportId,
            ...(input.requestId ? { requestId: input.requestId } : {}),
            metadata: { kind: input.kind, filterDigest, rowCount, byteCount, result, completedAt: now().toISOString() }
          });
        }
      }
    };
    return { mime: 'text/csv; charset=utf-8', content, exportId };
  };
}

type LogExportRouterInput = {
  authorize: BrokerAuthorizer;
  recheckSession: BrokerSessionRecheck;
  flags: OpsCsvExportDependencies['flags'];
  exportCsv: ReturnType<typeof createExportOpsCsv>;
  now?: () => Date;
  recheckIntervalMs?: number;
  /** Test seam may shorten the deadline; production always remains capped at 60 seconds. */
  exportTimeoutMs?: number;
};

function sendError(response: Response, status: number, code: string, requestId: string): void {
  if (!response.headersSent && !response.destroyed) response.status(status).json({ code, safeMessage: code, requestId });
}

function parseFilter(request: Request): OpsExportFilter | undefined {
  if (!request.is('application/json') || !Buffer.isBuffer(request.body)) return undefined;
  const body = request.body as Buffer;
  const text = body.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(body)) return undefined;
  try {
    const value = JSON.parse(text) as OpsExportFilter;
    if (!value || typeof value !== 'object' || !('kind' in value) || !('query' in value)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

function controllerFor(request: Request, response: Response): { controller: AbortController; cleanup(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const onClose = () => { if (!response.writableEnded) abort(); };
  request.once('aborted', abort);
  request.socket.once('close', abort);
  response.once('close', onClose);
  return {
    controller,
    cleanup() {
      request.off('aborted', abort);
      request.socket.off('close', abort);
      response.off('close', onClose);
    }
  };
}

async function writeCsv(response: Response, content: AsyncIterable<Buffer>, signal: AbortSignal): Promise<void> {
  for await (const chunk of content) {
    if (signal.aborted || response.destroyed) break;
    if (response.write(chunk)) continue;
    await new Promise<void>((resolve) => {
      const finish = () => { response.off('drain', finish); signal.removeEventListener('abort', finish); resolve(); };
      response.once('drain', finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
  if (!response.destroyed && !response.writableEnded) response.end();
}

export function createOpsCsvExportRouter(input: LogExportRouterInput): { logs: Router; issues: Router } {
  const recheckIntervalMs = Math.max(10, Math.min(input.recheckIntervalMs ?? MAX_RECHECK_INTERVAL_MS, MAX_RECHECK_INTERVAL_MS));
  const exportTimeoutMs = Math.max(1, Math.min(input.exportTimeoutMs ?? MAX_EXPORT_MS, MAX_EXPORT_MS));
  const now = input.now ?? (() => new Date());
  const buildRouter = (kind: 'logs' | 'issues') => {
    const router = express.Router();
    router.post('/export', express.raw({ type: () => true, limit: 65_536 }), async (request, response) => {
      const requestId = randomUUID();
      response.setHeader('Cache-Control', 'no-store');
      const { controller, cleanup } = controllerFor(request, response);
      let deadlineTimer: NodeJS.Timeout | undefined;
      let timedOut = false;
      try {
        let auth: Awaited<ReturnType<BrokerAuthorizer>>;
        try {
          auth = await input.authorize(request, { mutation: false, fresh: true, maxBodyBytes: 65_536 });
        } catch {
          sendError(response, 503, 'SESSION_CHECK_UNAVAILABLE', requestId);
          return;
        }
        if (!auth.ok) {
          sendError(response, auth.status, auth.code, requestId);
          return;
        }
        let flags: Record<string, boolean>;
        try { flags = await input.flags.read(); } catch {
          sendError(response, 503, 'FLAGS_UNAVAILABLE', requestId);
          return;
        }
        if (flags.console_read !== true || flags.log_export !== true) {
          sendError(response, 404, 'FEATURE_DISABLED', requestId);
          return;
        }
        const filter = parseFilter(request);
        if (!filter || filter.kind !== kind) {
          sendError(response, 400, 'INVALID_REQUEST', requestId);
          return;
        }
        const deadlineAt = performance.now() + exportTimeoutMs;
        deadlineTimer = setTimeout(() => { timedOut = true; controller.abort(); }, exportTimeoutMs);
        const result = await input.exportCsv({ kind, principal: auth.principal.ref, filter, signal: controller.signal, requestId, deadlineAt });
        const recordCancelled = async () => {
          controller.abort();
          await result.content[Symbol.asyncIterator]().next();
        };
        if (controller.signal.aborted) {
          // Start audit has already been written; open the iterator once so it records the cancelled result.
          await recordCancelled();
          if (timedOut) sendError(response, 504, 'EXPORT_TIMEOUT', requestId);
          return;
        }
        let check: Awaited<ReturnType<BrokerSessionRecheck>>;
        try { check = await input.recheckSession(auth.principal); } catch {
          check = { ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' };
        }
        if (!check.ok) {
          await recordCancelled();
          sendError(response, check.status, check.code, requestId);
          return;
        }
        if (check.principal.deadline.getTime() <= now().getTime()) {
          await recordCancelled();
          sendError(response, 401, 'SESSION_INACTIVE', requestId);
          return;
        }
        try { flags = await input.flags.read(); } catch {
          await recordCancelled();
          sendError(response, 503, 'FLAGS_UNAVAILABLE', requestId);
          return;
        }
        if (controller.signal.aborted) {
          await recordCancelled();
          if (timedOut) sendError(response, 504, 'EXPORT_TIMEOUT', requestId);
          return;
        }
        if (flags.console_read !== true || flags.log_export !== true) {
          await recordCancelled();
          sendError(response, 404, 'FEATURE_DISABLED', requestId);
          return;
        }
        response.status(200);
        response.setHeader('Content-Type', result.mime);
        response.setHeader('Content-Disposition', `attachment; filename="ops-${kind}.csv"`);
        response.setHeader('X-Request-Id', requestId);
        response.flushHeaders();

        const watcher = new AbortController();
        const watch = (async () => {
          while (!watcher.signal.aborted && !controller.signal.aborted) {
            await abortableDelay(recheckIntervalMs, watcher.signal);
            if (watcher.signal.aborted || controller.signal.aborted) break;
            let check: Awaited<ReturnType<BrokerSessionRecheck>>;
            try { check = await input.recheckSession(auth.principal); } catch {
              check = { ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' };
            }
            if (!check.ok) { controller.abort(); break; }
            try { flags = await input.flags.read(); } catch { controller.abort(); break; }
            if (flags.console_read !== true || flags.log_export !== true || check.principal.deadline.getTime() <= now().getTime()) {
              controller.abort();
              break;
            }
          }
        })();
        try { await writeCsv(response, result.content, controller.signal); }
        finally {
          watcher.abort();
          await watch;
        }
      } catch (error) {
        if (response.headersSent) {
          if (!response.destroyed) response.destroy();
          return;
        }
        if (controller.signal.aborted && !timedOut) return;
        if (timedOut) {
          sendError(response, 504, 'EXPORT_TIMEOUT', requestId);
          return;
        }
        if (error instanceof OpsCsvExportError) sendError(response, error.status, error.code, requestId);
        else sendError(response, 503, 'LOG_EXPORT_UNAVAILABLE', requestId);
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        cleanup();
      }
    });
    return router;
  };
  return { logs: buildRouter('logs'), issues: buildRouter('issues') };
}
