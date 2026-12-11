import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';

import {
  LOG_GAP_REASONS,
  LOG_SEGMENT_MAX_BYTES,
  LOG_SEGMENT_MAX_RECORDS,
  LOG_SEVERITIES,
  type LogBatchAck,
  type LogSegment
} from '../../../../../packages/contracts/src/opsLogs.js';
import { type NonceStore, verifyServerIngestRequest } from '../ingest/hmac.js';
import type { LogQuota } from './logQuota.js';
import {
  LogBatchRejection,
  type PostgresLogBatchRepository
} from './postgresLogBatchRepository.js';

export const LOG_BATCH_PATH = '/internal/v1/logs/batch';
export const LOG_WRITER_KEY_ID = 'ops-log-writer-v1';
const MAX_MESSAGE_CHARS = 8192;

export type LogRedactionPolicy = 'standard' | 'strict';
/** Sources the receiver accepts, with the redaction policy applied to each one. */
export type LogSourceAllowlist = ReadonlyMap<string, { redaction: LogRedactionPolicy }>;

const REDACTED = '[REDACTED]';
const SECRET_WORDS =
  'password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization|cookie|session(?:[_-]?id)?|csrf|signature';
// Key names match as a prefix/suffix family (access_token, client_secret, db_password, x-api-key...).
// Matched in two steps (whole key run, then this test) so no regex has nested quantifiers: a long
// token-like message must not be able to stall the receiver (ReDoS).
const SECRET_KEY_TEST = new RegExp(SECRET_WORDS, 'iu');
/** NUL and other C0 controls (except tab, LF, CR) plus DEL: PostgreSQL rejects 0x00 in text. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

/** Removes control characters; runs before redaction so a NUL cannot split a keyword. */
export function stripLogControlChars(message: string): string {
  return message.replace(CONTROL_CHARS, '');
}

/**
 * Receiver-side redaction applied before anything is stored, even when the writer already filtered:
 * a schema-valid record may still carry credentials. `strict` additionally masks e-mail addresses.
 * Control characters are removed first (a NUL would otherwise make PostgreSQL reject the segment
 * forever and block the source).
 */
export function redactLogMessage(message: string, policy: LogRedactionPolicy): string {
  let out = stripLogControlChars(message);
  out = out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
    REDACTED
  );
  out = out.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/gu, REDACTED);
  // Header-style credentials: the whole value up to end of line, whatever the scheme or separators.
  out = out.replace(
    /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie)(\s*[=:]\s*)[^\r\n]*/giu,
    `$1$2${REDACTED}`
  );
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, `$1 ${REDACTED}`);
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu, `$1${REDACTED}@`);
  // key=value, key: value and JSON/quoted forms ("key":"value", 'key': 'value'), escaped quotes included.
  out = out.replace(
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(["']?\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&;,"']+)/gu,
    (match: string, key: string, separator: string) =>
      SECRET_KEY_TEST.test(key) ? `${key}${separator}${REDACTED}` : match
  );
  if (policy === 'strict') {
    out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, REDACTED);
  }
  return out;
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/u);
const isoUtc = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u)
  .refine((value) => Number.isFinite(Date.parse(value)));
const decimal = z.string().regex(/^\d{1,40}$/u);
/** Metadata strings (ids, units, cursors) carry no control characters; they are rejected, not rewritten. */
const short = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !HAS_CONTROL_CHARS.test(value), 'control characters');

const cursorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('journal'), bootId: short(128), value: short(512) }).strict(),
  z
    .object({
      kind: z.literal('file'),
      device: decimal,
      inode: decimal,
      byteOffset: decimal,
      generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
    })
    .strict()
]);

const recordSchema = z
  .object({
    id: hex64,
    occurredAt: isoUtc,
    sourceId: short(128),
    unit: short(256),
    severity: z.enum(LOG_SEVERITIES),
    message: z.string().max(MAX_MESSAGE_CHARS),
    requestId: short(128).optional(),
    release: short(128).optional(),
    self: z.boolean()
  })
  .strict();

const gapSchema = z
  .object({
    sourceId: short(128),
    from: cursorSchema,
    to: cursorSchema.nullable(),
    observedAt: isoUtc,
    count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    reason: z.enum(LOG_GAP_REASONS)
  })
  .strict();

const segmentSchema = z
  .object({
    segmentId: hex64,
    sourceId: short(128),
    from: cursorSchema,
    to: cursorSchema,
    records: z.array(recordSchema),
    gap: gapSchema.optional()
  })
  .strict();

type HeaderBag = Readonly<Record<string, string | undefined>>;

export type LogBatchAcceptor = (raw: Buffer, headers: HeaderBag) => Promise<LogBatchAck>;

/** Namespaces writer nonces away from the ingest nonces that share the same table. */
function prefixedNonceStore(store: NonceStore): NonceStore {
  return {
    consume: (nonce, expiresAt, now) => store.consume(`log-writer-v1:${nonce}`, expiresAt, now)
  };
}

export function createLogBatchAcceptor(input: {
  secret: () => Promise<string | null>;
  nonceStore: NonceStore;
  sources: LogSourceAllowlist;
  quota: LogQuota;
  repository: Pick<PostgresLogBatchRepository, 'acceptLogSegment' | 'isLogIngestEnabled'>;
  readFreeBytes: () => Promise<number>;
  now?: () => Date;
  onUnexpectedError?: (error: unknown) => void;
}): LogBatchAcceptor {
  const nonceStore = prefixedNonceStore(input.nonceStore);
  return async (raw, headers) => {
    const now = (input.now ?? (() => new Date()))();
    if (headers['x-ops-key-id'] !== LOG_WRITER_KEY_ID) {
      throw new LogBatchRejection(401, 'INVALID_KEY');
    }
    const secret = await input.secret();
    if (!secret) throw new LogBatchRejection(503, 'LOG_WRITER_UNAVAILABLE', 30);
    const rawBody = raw.toString('utf8');
    // Signing covers the exact bytes; a body that does not survive a UTF-8 round trip is not valid JSON text.
    if (!Buffer.from(rawBody, 'utf8').equals(raw))
      throw new LogBatchRejection(400, 'INVALID_ENCODING');
    const verification = await verifyServerIngestRequest({
      method: 'POST',
      path: LOG_BATCH_PATH,
      timestamp: headers['x-ops-timestamp'] ?? '',
      nonce: headers['x-ops-nonce'] ?? '',
      rawBody,
      secret,
      signature: headers['x-ops-signature'] ?? '',
      nonceStore,
      now
    });
    if (!verification.ok) throw new LogBatchRejection(401, verification.code);

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new LogBatchRejection(400, 'INVALID_JSON');
    }
    if (
      json &&
      typeof json === 'object' &&
      Array.isArray((json as { records?: unknown }).records) &&
      (json as { records: unknown[] }).records.length > LOG_SEGMENT_MAX_RECORDS
    ) {
      throw new LogBatchRejection(413, 'TOO_MANY_RECORDS');
    }
    const parsed = segmentSchema.safeParse(json);
    if (!parsed.success) throw new LogBatchRejection(400, 'INVALID_SEGMENT');
    const parsedSegment = parsed.data;

    const source = input.sources.get(parsedSegment.sourceId);
    if (!source) throw new LogBatchRejection(403, 'SOURCE_NOT_ALLOWED');
    const ids = new Set<string>();
    for (const record of parsedSegment.records) {
      if (record.sourceId !== parsedSegment.sourceId || ids.has(record.id)) {
        throw new LogBatchRejection(400, 'INVALID_SEGMENT');
      }
      ids.add(record.id);
    }
    if (parsedSegment.gap && parsedSegment.gap.sourceId !== parsedSegment.sourceId) {
      throw new LogBatchRejection(400, 'INVALID_SEGMENT');
    }

    const segment = {
      ...parsedSegment,
      records: parsedSegment.records.map((record) => ({
        ...record,
        message: redactLogMessage(record.message, source.redaction)
      }))
    } as LogSegment;

    try {
      if (!(await input.repository.isLogIngestEnabled())) {
        throw new LogBatchRejection(503, 'LOG_INGEST_DISABLED', 30);
      }
      return await input.repository.acceptLogSegment({
        segment,
        quota: input.quota,
        freeBytes: await input.readFreeBytes(),
        receivedAt: now
      });
    } catch (error) {
      if (error instanceof LogBatchRejection) throw error;
      input.onUnexpectedError?.(error);
      // No durable ACK could be written: the writer keeps its cursor and retries.
      throw new LogBatchRejection(503, 'LOG_STORE_UNAVAILABLE', 5);
    }
  };
}

const HEADER_NAMES = ['x-ops-key-id', 'x-ops-timestamp', 'x-ops-nonce', 'x-ops-signature'] as const;

/** Mounted by the ingest-only app at /internal/v1/logs, so it serves POST /internal/v1/logs/batch. */
export function createLogBatchRouter(input: { accept: LogBatchAcceptor }): Router {
  const router = express.Router();
  const body = express.raw({ type: 'application/json', limit: LOG_SEGMENT_MAX_BYTES });
  router.post('/batch', body, async (request: Request, response: Response, next: NextFunction) => {
    try {
      if (!Buffer.isBuffer(request.body)) {
        response.status(415).json({ accepted: false, code: 'UNSUPPORTED_MEDIA_TYPE' });
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const name of HEADER_NAMES) headers[name] = request.get(name) ?? undefined;
      const ack = await input.accept(request.body, headers);
      response.status(202).json(ack);
    } catch (error) {
      if (error instanceof LogBatchRejection) {
        if (error.retryAfterSeconds !== undefined) {
          response.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
        response.status(error.status).json({ accepted: false, code: error.code });
        return;
      }
      next(error);
    }
  });
  router.use(
    (error: { type?: string }, _request: Request, response: Response, next: NextFunction) => {
      if (error.type === 'entity.too.large') {
        response.status(413).json({ accepted: false, code: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      next(error);
    }
  );
  return router;
}
