import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';

import type {
  LogQuery,
  LogQueryPage,
  LogSourceCoverage,
  LogStreamEvent,
  LogTailPage
} from '../../../../../packages/contracts/src/opsLogs.js';
import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';
import { ReaderError, querySourceLogs } from '../../logagent/reader.js';
import { HAS_CONTROL_CHARS } from '../../logagent/redact.js';
import { LogQueryInputError } from './logQueryRepository.js';
import type { BrokerAuthorizer, BrokerSessionRecheck } from '../../broker/platformAuthorizer.js';

const MAX_BODY_BYTES = 65_536;
const MAX_INDEXED_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_SOURCE_WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_LOG_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_TAIL_LIFETIME_MS = 60_000;
const MAX_RECHECK_INTERVAL_MS = 10_000;
const SOURCE_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const REQUEST_ID = /^REQ_[A-Za-z0-9_-]{1,100}$/u;
const ISO_UTC = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u)
  .refine((value) => Number.isFinite(Date.parse(value)));
const logQuerySchema = z
  .object({
    sourceIds: z.array(z.string().regex(SOURCE_ID)).min(1).max(8),
    from: ISO_UTC,
    to: ISO_UTC,
    term: z
      .string()
      .max(200)
      .refine((value) => !HAS_CONTROL_CHARS.test(value))
      .optional(),
    requestId: z
      .string()
      .max(128)
      .refine((value) => !HAS_CONTROL_CHARS.test(value))
      .optional(),
    issueId: z.string().regex(UUID).optional(),
    after: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(5000).optional(),
    layer: z.enum(['indexed', 'source'])
  })
  .strict();

type Failure = { ok: false; status: 401 | 403 | 503; code: string };
type IssueWindowResolver = (
  issueId: string,
  signal: AbortSignal
) => Promise<{ occurredAt: string; requestId?: string } | null>;
type IndexedQuery = (query: LogQuery, signal: AbortSignal) => Promise<LogQueryPage>;
type TailQuery = (
  input: { sourceId: string; after?: string },
  signal: AbortSignal
) => Promise<LogTailPage>;
type CoverageQuery = (signal: AbortSignal) => Promise<readonly LogSourceCoverage[]>;

export type OpsLogQueryRouterInput = {
  authorize: BrokerAuthorizer;
  recheckSession: BrokerSessionRecheck;
  flags: { read(): Promise<Record<string, boolean>> };
  queryIndexed: IndexedQuery;
  queryCoverage: CoverageQuery;
  queryTail: TailQuery;
  querySource: typeof querySourceLogs;
  resolveIssue: IssueWindowResolver;
  now?: () => Date;
  pollIntervalMs?: number;
  sessionRecheckIntervalMs?: number;
  streamTtlMs?: number;
  coverageDeadlineMs?: number;
};

function sendError(response: Response, requestId: string, status: number, code: string): void {
  if (response.headersSent || response.destroyed) return;
  response.status(status).json({ code, safeMessage: code, requestId });
}

function requestController(
  request: Request,
  response: Response
): {
  controller: AbortController;
  cleanup(): void;
} {
  const controller = new AbortController();
  const onAborted = () => controller.abort();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  const onSocketClose = () => controller.abort();
  request.once('aborted', onAborted);
  request.socket.once('close', onSocketClose);
  response.once('close', onClose);
  return {
    controller,
    cleanup: () => {
      request.off('aborted', onAborted);
      request.socket.off('close', onSocketClose);
      response.off('close', onClose);
    }
  };
}

function validWindow(query: LogQuery, now: Date): boolean {
  const from = Date.parse(query.from);
  const to = Date.parse(query.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return false;
  const maxWindow = query.layer === 'source' ? MAX_SOURCE_WINDOW_MS : MAX_INDEXED_WINDOW_MS;
  if (to - from > maxWindow) return false;
  if (from < now.getTime() - MAX_LOG_AGE_MS || to > now.getTime() + 60_000) return false;
  if (query.layer === 'indexed' && (query.limit ?? 100) > 500) return false;
  if (query.layer === 'source' && query.after !== undefined) return false;
  return true;
}

async function requireLogFlags(
  flags: OpsLogQueryRouterInput['flags'],
  response: Response,
  requestId: string
): Promise<boolean> {
  let values: Record<string, boolean>;
  try {
    values = await flags.read();
  } catch {
    sendError(response, requestId, 503, 'FLAGS_UNAVAILABLE');
    return false;
  }
  if (values.console_read !== true || values.log_reader !== true) {
    sendError(response, requestId, 404, 'FEATURE_DISABLED');
    return false;
  }
  return true;
}

async function authorize(
  input: OpsLogQueryRouterInput,
  request: Request,
  response: Response,
  requestId: string,
  fresh: boolean
) {
  try {
    const result = await input.authorize(request, {
      mutation: false,
      ...(fresh ? { fresh: true } : {}),
      maxBodyBytes: MAX_BODY_BYTES
    });
    if (!result.ok) sendError(response, requestId, result.status, result.code);
    return result;
  } catch {
    sendError(response, requestId, 503, 'SESSION_CHECK_UNAVAILABLE');
    return { ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' } satisfies Failure;
  }
}

function parseJsonQuery(request: Request): LogQuery | undefined {
  if (!request.is('application/json') || !Buffer.isBuffer(request.body)) return undefined;
  const raw = request.body as Buffer;
  const text = raw.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(raw)) return undefined;
  try {
    const parsed = logQuerySchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    if (new Set(parsed.data.sourceIds).size !== parsed.data.sourceIds.length) return undefined;
    const value = parsed.data;
    return {
      sourceIds: value.sourceIds,
      from: value.from,
      to: value.to,
      layer: value.layer,
      ...(value.term === undefined ? {} : { term: value.term }),
      ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
      ...(value.issueId === undefined ? {} : { issueId: value.issueId }),
      ...(value.after === undefined ? {} : { after: value.after }),
      ...(value.limit === undefined ? {} : { limit: value.limit })
    };
  } catch {
    return undefined;
  }
}

function parseTailQuery(request: Request): { sourceId: string; after?: string } | undefined {
  const params = new URL(request.originalUrl, 'http://broker.invalid').searchParams;
  const keys = [...params.keys()];
  if (keys.some((key) => key !== 'sourceId' && key !== 'after')) return undefined;
  const sourceIds = params.getAll('sourceId');
  const afterValues = params.getAll('after');
  if (sourceIds.length !== 1 || afterValues.length > 1 || !SOURCE_ID.test(sourceIds[0] ?? '')) {
    return undefined;
  }
  const after = afterValues[0];
  if (after !== undefined && (after.length < 1 || after.length > 512)) return undefined;
  return { sourceId: sourceIds[0]!, ...(after === undefined ? {} : { after }) };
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

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      }
    );
  });
}

async function writeSse(
  response: Response,
  event: LogStreamEvent,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted || response.destroyed) return false;
  const frame = [
    ...(event.type === 'control' ? [] : [`id: ${event.cursor}`]),
    `event: ${event.type}`,
    `data: ${JSON.stringify(event)}`,
    '',
    ''
  ].join('\n');
  if (response.write(frame)) return true;
  return new Promise((resolve) => {
    const finish = (drained: boolean) => {
      response.off('drain', onDrain);
      signal.removeEventListener('abort', onAbort);
      resolve(drained);
    };
    const onDrain = () => finish(true);
    const onAbort = () => finish(false);
    response.once('drain', onDrain);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) finish(false);
  });
}

function readerStatus(error: ReaderError): number {
  if (
    error.status === 400 ||
    error.status === 403 ||
    error.status === 429 ||
    error.status === 503
  ) {
    return error.status;
  }
  return error.status >= 500 ? 503 : 400;
}

export function createOpsLogQueryRouter(input: OpsLogQueryRouterInput): Router {
  const router = express.Router();
  const now = input.now ?? (() => new Date());
  const pollIntervalMs = Math.max(10, Math.min(input.pollIntervalMs ?? 500, 5_000));
  const recheckIntervalMs = Math.max(
    10,
    Math.min(input.sessionRecheckIntervalMs ?? MAX_RECHECK_INTERVAL_MS, MAX_RECHECK_INTERVAL_MS)
  );
  const requestedTtlMs = Math.max(
    1,
    Math.min(input.streamTtlMs ?? MAX_TAIL_LIFETIME_MS, MAX_TAIL_LIFETIME_MS)
  );
  const coverageDeadlineMs = Math.max(1, Math.min(input.coverageDeadlineMs ?? 5_000, 5_000));

  router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/coverage', async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    const requestId = randomUUID();
    const { controller, cleanup } = requestController(request, response);
    const auth = await authorize(input, request, response, requestId, false);
    if (!auth.ok || response.headersSent || controller.signal.aborted) {
      cleanup();
      return;
    }
    if (!(await requireLogFlags(input.flags, response, requestId))) {
      cleanup();
      return;
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, coverageDeadlineMs);
    try {
      const result = await raceWithAbort(input.queryCoverage(controller.signal), controller.signal);
      if (timedOut) {
        sendError(response, requestId, 503, 'LOG_COVERAGE_TIMEOUT');
        return;
      }
      if (!controller.signal.aborted && result !== undefined) response.status(200).json(result);
    } catch {
      if (!controller.signal.aborted) sendError(response, requestId, 503, 'LOG_COVERAGE_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  });

  router.post(
    '/query',
    express.raw({ type: () => true, limit: MAX_BODY_BYTES }),
    async (request: Request, response: Response) => {
      response.setHeader('Cache-Control', 'no-store');
      const requestId = randomUUID();
      const { controller, cleanup } = requestController(request, response);
      const auth = await authorize(input, request, response, requestId, false);
      if (!auth.ok || response.headersSent || controller.signal.aborted) {
        cleanup();
        return;
      }
      if (!(await requireLogFlags(input.flags, response, requestId))) {
        cleanup();
        return;
      }
      const query = parseJsonQuery(request);
      if (!query || !validWindow(query, now())) {
        sendError(response, requestId, 400, 'INVALID_REQUEST');
        cleanup();
        return;
      }
      try {
        let effectiveQuery = query;
        if (query.issueId) {
          const issue = await input.resolveIssue(query.issueId, controller.signal);
          if (!issue) {
            sendError(response, requestId, 404, 'ISSUE_NOT_FOUND');
            return;
          }
          const occurredAt = Date.parse(issue.occurredAt);
          const nowMs = now().getTime();
          if (
            !Number.isFinite(occurredAt) ||
            occurredAt < nowMs - MAX_LOG_AGE_MS + 2 * 60_000 ||
            occurredAt > nowMs + 60_000
          ) {
            sendError(response, requestId, 404, 'ISSUE_NOT_FOUND');
            return;
          }
          effectiveQuery = {
            ...query,
            from: new Date(occurredAt - 2 * 60_000).toISOString(),
            to: new Date(occurredAt + 2 * 60_000).toISOString(),
            ...(issue.requestId && REQUEST_ID.test(issue.requestId)
              ? { requestId: issue.requestId }
              : {})
          };
        }
        if (effectiveQuery.layer === 'indexed') {
          response.status(200).json(await input.queryIndexed(effectiveQuery, controller.signal));
          return;
        }
        const page = await input.querySource({
          query: effectiveQuery,
          principal: auth.principal.ref as OpsPrincipalRef,
          signal: controller.signal
        });
        if (!controller.signal.aborted) response.status(200).json(page);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof LogQueryInputError) {
          sendError(response, requestId, error.status, error.code);
          return;
        }
        if (error instanceof ReaderError) {
          sendError(response, requestId, readerStatus(error), error.code);
          return;
        }
        sendError(response, requestId, 503, 'LOG_QUERY_UNAVAILABLE');
      } finally {
        cleanup();
      }
    }
  );

  router.get('/tail', async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    const requestId = randomUUID();
    const { controller, cleanup } = requestController(request, response);
    const auth = await authorize(input, request, response, requestId, true);
    if (!auth.ok || response.headersSent || controller.signal.aborted) {
      cleanup();
      return;
    }
    if (!(await requireLogFlags(input.flags, response, requestId))) {
      cleanup();
      return;
    }
    const query = parseTailQuery(request);
    if (!query) {
      sendError(response, requestId, 400, 'INVALID_REQUEST');
      cleanup();
      return;
    }
    let after = query.after;
    let firstPage: LogTailPage;
    try {
      firstPage = await input.queryTail(query, controller.signal);
    } catch (error) {
      cleanup();
      if (controller.signal.aborted) return;
      if (error instanceof LogQueryInputError) {
        sendError(response, requestId, error.status, error.code);
        return;
      }
      sendError(response, requestId, 503, 'LOG_READER_UNAVAILABLE');
      return;
    }
    if (controller.signal.aborted) {
      cleanup();
      return;
    }

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('X-Accel-Buffering', 'no');
    response.setHeader('Connection', 'keep-alive');
    response.flushHeaders();
    const startedAt = performance.now();
    let deadlineAt = Math.min(
      startedAt + requestedTtlMs,
      startedAt + Math.max(1, auth.principal.deadline.getTime() - now().getTime())
    );
    let page = firstPage;

    const stopWithControl = (event: LogStreamEvent) => {
      if (controller.signal.aborted) return;
      void writeSse(response, event, controller.signal).catch(() => undefined);
      controller.abort();
    };
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(
        () => stopWithControl({ type: 'control', code: 'stream-expired' }),
        Math.max(0, deadlineAt - performance.now())
      );
    };
    armDeadline();

    void (async () => {
      let nextRecheckAt = startedAt + recheckIntervalMs;
      try {
        while (!controller.signal.aborted) {
          const untilRecheck = nextRecheckAt - performance.now();
          if (untilRecheck > 0) {
            await abortableDelay(
              Math.min(untilRecheck, Math.max(1, deadlineAt - performance.now())),
              controller.signal
            );
          }
          if (controller.signal.aborted) return;
          if (performance.now() >= deadlineAt) {
            stopWithControl({ type: 'control', code: 'stream-expired' });
            return;
          }

          let check: Awaited<ReturnType<BrokerSessionRecheck>> | undefined;
          try {
            check = await raceWithAbort(
              Promise.resolve().then(() => input.recheckSession(auth.principal)),
              controller.signal
            );
          } catch {
            stopWithControl({
              type: 'control',
              code: 'upstream-unavailable',
              reason: 'SESSION_CHECK_UNAVAILABLE'
            });
            return;
          }
          if (controller.signal.aborted) return;
          if (!check?.ok) {
            stopWithControl({
              type: 'control',
              code: 'session-ended',
              reason: check?.code ?? 'SESSION_CHECK_UNAVAILABLE'
            });
            return;
          }

          let flags: Record<string, boolean> | undefined;
          try {
            flags = await raceWithAbort(
              Promise.resolve().then(() => input.flags.read()),
              controller.signal
            );
          } catch {
            stopWithControl({
              type: 'control',
              code: 'upstream-unavailable',
              reason: 'FLAGS_UNAVAILABLE'
            });
            return;
          }
          if (controller.signal.aborted) return;
          if (!flags) return;
          if (flags.console_read !== true || flags.log_reader !== true) {
            stopWithControl({
              type: 'control',
              code: 'session-ended',
              reason: 'FEATURE_DISABLED'
            });
            return;
          }

          deadlineAt = Math.min(
            deadlineAt,
            startedAt + Math.max(1, check.principal.deadline.getTime() - now().getTime())
          );
          armDeadline();
          nextRecheckAt = performance.now() + recheckIntervalMs;
        }
      } catch {
        stopWithControl({ type: 'control', code: 'upstream-unavailable' });
      }
    })();

    try {
      if (!(await writeSse(response, { type: 'control', code: 'opened' }, controller.signal)))
        return;
      while (!controller.signal.aborted && performance.now() < deadlineAt) {
        for (const event of page.events) {
          if (!(await writeSse(response, event, controller.signal))) return;
          after = event.cursor;
        }
        after = page.nextCursor ?? after;
        const delay = Math.min(pollIntervalMs, Math.max(1, deadlineAt - performance.now()));
        await abortableDelay(delay, controller.signal);
        if (controller.signal.aborted || performance.now() >= deadlineAt) break;
        try {
          page = await input.queryTail(
            { sourceId: query.sourceId, ...(after ? { after } : {}) },
            controller.signal
          );
        } catch {
          if (!controller.signal.aborted) {
            await writeSse(
              response,
              { type: 'control', code: 'upstream-unavailable' },
              controller.signal
            );
          }
          break;
        }
      }
      if (!controller.signal.aborted && performance.now() >= deadlineAt) {
        stopWithControl({ type: 'control', code: 'stream-expired' });
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      controller.abort();
      cleanup();
      if (!response.writableEnded && !response.destroyed) response.end();
    }
  });

  router.use(
    (error: { type?: string }, _request: Request, response: Response, next: NextFunction) => {
      if (response.destroyed) {
        next(error);
        return;
      }
      const requestId = randomUUID();
      if (error.type === 'entity.too.large') {
        sendError(response, requestId, 413, 'REQUEST_TOO_LARGE');
        return;
      }
      sendError(response, requestId, 400, 'INVALID_REQUEST');
    }
  );
  return router;
}
