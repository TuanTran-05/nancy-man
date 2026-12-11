import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { chmod, lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { PassThrough, pipeline, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';

import { z } from 'zod';

import type {
  LogQuery,
  LogQueryPage,
  LogRecord,
  Severity
} from '../../../../packages/contracts/src/opsLogs.js';
import type { OpsPrincipalRef } from '../../../../packages/contracts/src/opsPrincipal.js';
import { redactLogMessage } from './redact.js';
import { loadSourceManifest, type SourceSpec } from './sourceManifest.js';

/* ============================================================================================
 * On-host log reader (OM-24). Answers `layer: 'source'` queries from the manifest sources only.
 * Everything a caller can influence is a source id from the manifest, a window, a term and a
 * request id: never a path, glob or command. Files are opened by descriptor with O_NOFOLLOW and
 * checked (regular file, expected owner); gzip is streamed and counted on the decompressed bytes.
 * Machine-wide budget: 2 concurrent queries, 1 per admin, 20 files, 15 s, 200 MB scanned, 5 000
 * records, 2 MiB output. Auth sources return a counter only. Messages are re-redacted before they
 * are serialised. Journal sources are not served by this reader (partial: source-unavailable).
 * ============================================================================================ */

export const READER_SOCKET_PATH = '/run/edutrack-ops-log/reader.sock';

export type ReaderLimits = {
  maxSources: number;
  maxWindowMs: number;
  maxRecords: number;
  defaultRecords: number;
  maxOutputBytes: number;
  maxScanBytes: number;
  maxFiles: number;
  deadlineMs: number;
  globalConcurrency: number;
  perPrincipalConcurrency: number;
  maxLineBytes: number;
};

export const DEFAULT_READER_LIMITS: ReaderLimits = {
  maxSources: 8,
  maxWindowMs: 24 * 60 * 60 * 1000,
  maxRecords: 5000,
  defaultRecords: 100,
  maxOutputBytes: 2 * 1024 * 1024,
  maxScanBytes: 200_000_000,
  maxFiles: 20,
  deadlineMs: 15_000,
  globalConcurrency: 2,
  perPrincipalConcurrency: 1,
  maxLineBytes: 65_536
};

export class ReaderError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code);
    this.name = 'ReaderError';
  }
}

export type SourceReaderDeps = {
  sources: readonly SourceSpec[];
  limits?: Partial<ReaderLimits>;
  /** Test seam: awaited after a file was opened and verified, before it is read. */
  onFileOpened?: (path: string) => Promise<void>;
};

export type SourceReader = {
  query(input: {
    query: LogQuery;
    principal: OpsPrincipalRef;
    signal: AbortSignal;
  }): Promise<LogQueryPage>;
  stats: { lastScannedBytes: number };
};

const MAX_MESSAGE_CHARS = 4096;
const TERM_MAX_CHARS = 200;
const REQUEST_ID_MAX_CHARS = 128;
const TIME_PREFIX =
  /^\[?(\d{4})[-/](\d{2})[-/](\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})?\]?/u;
const LEVEL_WORD =
  /\b(critical|crit|fatal|emerg|emergency|alert|error|err|warning|warn|notice|info|debug|trace)\b/iu;
const REQUEST_ID_FORMAT = /^REQ_[A-Za-z0-9_-]{1,100}$/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

function severityOf(word: string | undefined): Severity | null {
  if (!word) return null;
  const w = word.toLowerCase();
  if (['critical', 'crit', 'fatal', 'emerg', 'emergency', 'alert'].includes(w)) return 'critical';
  if (w === 'error' || w === 'err') return 'error';
  if (w === 'warning' || w === 'warn') return 'warning';
  if (w === 'notice') return 'notice';
  if (w === 'info') return 'info';
  return 'debug';
}

function parseTime(text: string): number | null {
  const match = TIME_PREFIX.exec(text);
  if (!match) return null;
  const zone = match[6] ?? 'Z';
  const normalised = /^[+-]\d{4}$/u.test(zone) ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  const value = Date.parse(
    `${match[1]}-${match[2]}-${match[3]}T${match[4]}${match[5] ?? ''}${normalised}`
  );
  return Number.isFinite(value) ? value : null;
}

type LineFacts = { at: number | null; severity: Severity; requestId?: string };

function lineFacts(text: string): LineFacts {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      const rawTime = [json.at, json.time, json.timestamp, json.ts].find(
        (v) => typeof v === 'string'
      );
      const level = [json.level, json.severity].find((v) => typeof v === 'string') as
        | string
        | undefined;
      const status = Number(json.status);
      const severity =
        severityOf(level) ?? (status >= 500 ? 'error' : status >= 400 ? 'warning' : 'info');
      const at = typeof rawTime === 'string' ? (parseTime(rawTime) ?? Date.parse(rawTime)) : null;
      const request = typeof json.request_id === 'string' ? json.request_id : undefined;
      return {
        at: at !== null && Number.isFinite(at) ? at : null,
        severity,
        ...(request && REQUEST_ID_FORMAT.test(request) ? { requestId: request } : {})
      };
    } catch {
      /* plain text */
    }
  }
  const request = /\bREQ_[A-Za-z0-9_-]{1,100}\b/u.exec(text)?.[0];
  return {
    at: parseTime(text),
    severity: severityOf(LEVEL_WORD.exec(text.slice(0, 256))?.[1]) ?? 'info',
    ...(request ? { requestId: request } : {})
  };
}

type Candidate = { path: string; mtimeMs: number; gzip: boolean; live: boolean };

type Reason = NonNullable<LogQueryPage['reason']>;
const REASON_RANK: Record<Reason, number> = { 'source-unavailable': 1, limit: 2, timeout: 3 };

export function createSourceReader(deps: SourceReaderDeps): SourceReader {
  const limits: ReaderLimits = { ...DEFAULT_READER_LIMITS, ...deps.limits };
  const byId = new Map(deps.sources.map((source) => [source.id, source]));
  const stats = { lastScannedBytes: 0 };
  let active = 0;
  const activePrincipals = new Set<string>();

  function validate(query: LogQuery): {
    sources: SourceSpec[];
    from: number;
    to: number;
    limit: number;
  } {
    const bad = (code: string) => new ReaderError(code, 400);
    if (query.layer !== 'source') throw bad('READER_LAYER_INVALID');
    if (query.issueId !== undefined || query.after !== undefined)
      throw bad('READER_FIELD_UNSUPPORTED');
    if (
      !Array.isArray(query.sourceIds) ||
      query.sourceIds.length < 1 ||
      query.sourceIds.length > limits.maxSources
    ) {
      throw bad('READER_SOURCES_INVALID');
    }
    const sources: SourceSpec[] = [];
    for (const id of new Set(query.sourceIds)) {
      const source = typeof id === 'string' ? byId.get(id) : undefined;
      if (!source) throw bad('READER_SOURCE_UNKNOWN');
      sources.push(source);
    }
    if (typeof query.from !== 'string' || typeof query.to !== 'string')
      throw bad('READER_WINDOW_INVALID');
    if (!ISO_UTC.test(query.from) || !ISO_UTC.test(query.to)) throw bad('READER_WINDOW_INVALID');
    const from = Date.parse(query.from);
    const to = Date.parse(query.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
      throw bad('READER_WINDOW_INVALID');
    if (to - from > limits.maxWindowMs) throw bad('READER_WINDOW_TOO_LARGE');
    if (
      query.term !== undefined &&
      (typeof query.term !== 'string' || query.term.length > TERM_MAX_CHARS)
    ) {
      throw bad('READER_TERM_INVALID');
    }
    if (
      query.requestId !== undefined &&
      (typeof query.requestId !== 'string' || query.requestId.length > REQUEST_ID_MAX_CHARS)
    ) {
      throw bad('READER_REQUEST_ID_INVALID');
    }
    let limit = limits.defaultRecords;
    if (query.limit !== undefined) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > limits.maxRecords) {
        throw bad('READER_LIMIT_INVALID');
      }
      limit = query.limit;
    }
    return { sources, from, to, limit: Math.min(limit, limits.maxRecords) };
  }

  async function candidates(source: Extract<SourceSpec, { kind: 'file' }>, fromMs: number) {
    let unavailable = false;
    const found: Candidate[] = [{ path: source.path, mtimeMs: Infinity, gzip: false, live: true }];
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await readdir(source.rotationDir, { withFileTypes: true });
    } catch {
      unavailable = true;
    }
    const rotated: Candidate[] = [];
    for (const entry of entries) {
      if (!entry.name.startsWith(source.rotationPrefix)) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) {
        unavailable = true;
        continue;
      }
      const gzip = entry.name.endsWith('.gz');
      if (/\.(?:xz|zst|bz2|zip)$/u.test(entry.name)) {
        unavailable = true;
        continue;
      }
      const path = join(source.rotationDir, entry.name);
      try {
        const info = await lstat(path);
        if (info.mtimeMs < fromMs) continue; // last written before the window: nothing inside it
        rotated.push({ path, mtimeMs: info.mtimeMs, gzip, live: false });
      } catch {
        unavailable = true;
      }
    }
    rotated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { list: [...found, ...rotated], unavailable };
  }

  async function runQuery(
    query: LogQuery,
    plan: ReturnType<typeof validate>,
    signal: AbortSignal
  ): Promise<LogQueryPage> {
    const deadline = AbortSignal.timeout(limits.deadlineMs);
    let reason: Reason | null = null;
    const flag = (next: Reason) => {
      if (reason === null || REASON_RANK[next] > REASON_RANK[reason]) reason = next;
    };
    const check = (): 'stop' | null => {
      if (signal.aborted) throw new ReaderError('CANCELLED', 499);
      if (deadline.aborted) {
        flag('timeout');
        return 'stop';
      }
      return null;
    };

    const records: LogRecord[] = [];
    let scanned = 0;
    let outputBytes = 2;
    let filesBudget = limits.maxFiles; // shared by every source of this query
    let done = false;
    const term = query.term?.toLowerCase();

    for (const source of plan.sources) {
      if (done) break;
      if (source.kind !== 'file') {
        flag('source-unavailable');
        continue;
      }
      const auth = source.mode === 'auth_counts';
      let authCount = 0;
      const listing = await candidates(source, plan.from);
      if (listing.unavailable) flag('source-unavailable');
      let files = listing.list;
      if (files.length > filesBudget) {
        files = files.slice(0, filesBudget);
        flag('limit');
      }
      filesBudget -= files.length;

      for (const file of files) {
        if (check()) {
          done = true;
          break;
        }
        let handle: FileHandle | undefined;
        let stream: (Readable & AsyncIterable<Buffer>) | undefined;
        const onAbort = () => stream?.destroy();
        signal.addEventListener('abort', onAbort);
        deadline.addEventListener('abort', onAbort);
        try {
          try {
            handle = await open(
              file.path,
              fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
            );
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (!(file.live && code === 'ENOENT')) flag('source-unavailable');
            continue;
          }
          const info = await handle.stat();
          if (!info.isFile() || info.uid !== source.ownerUid) {
            flag('source-unavailable');
            continue;
          }
          await deps.onFileOpened?.(file.path);
          if (check()) {
            done = true;
            break;
          }

          const raw = handle.createReadStream({ highWaterMark: 65_536, autoClose: false });
          if (file.gzip) {
            const out = new PassThrough();
            pipeline(raw, createGunzip(), out, () => undefined);
            stream = out as unknown as Readable & AsyncIterable<Buffer>;
          } else {
            stream = raw as unknown as Readable & AsyncIterable<Buffer>;
          }

          const decoder = new StringDecoder('utf8');
          let carry = '';
          let overflow = false;
          let offset = 0;
          let lastAt: number | null = null;
          const fileMtime = info.mtimeMs;

          const handleLine = (text: string, lineOffset: number): boolean => {
            const facts = lineFacts(text);
            const at = facts.at ?? lastAt ?? fileMtime;
            if (facts.at !== null) lastAt = facts.at;
            if (at < plan.from || at > plan.to) return true;
            if (auth) {
              authCount += 1;
              return true;
            }
            if (query.requestId !== undefined && facts.requestId !== query.requestId) return true;
            const message = redactLogMessage(text.trim(), source.redaction ?? 'standard').slice(
              0,
              MAX_MESSAGE_CHARS
            );
            if (term !== undefined && !message.toLowerCase().includes(term)) return true;
            if (records.length >= plan.limit) {
              flag('limit');
              return false;
            }
            const record: LogRecord = {
              id: createHash('sha256')
                .update(`${source.id}|${info.dev}:${info.ino}|${lineOffset}`)
                .digest('hex'),
              occurredAt: new Date(at).toISOString(),
              sourceId: source.id,
              unit: source.id,
              severity: facts.severity,
              message,
              ...(facts.requestId ? { requestId: facts.requestId } : {}),
              self: false
            };
            const size = Buffer.byteLength(JSON.stringify(record), 'utf8') + 1;
            if (outputBytes + size > limits.maxOutputBytes) {
              flag('limit');
              return false;
            }
            outputBytes += size;
            records.push(record);
            return true;
          };

          try {
            read: for await (const chunk of stream) {
              scanned += chunk.length;
              const text = carry + decoder.write(chunk);
              const parts = text.split('\n');
              carry = parts.pop() ?? '';
              for (const part of parts) {
                const lineOffset = offset;
                offset += Buffer.byteLength(part) + 1;
                if (overflow) {
                  overflow = false;
                  continue;
                }
                if (
                  !handleLine(
                    part.length > limits.maxLineBytes ? part.slice(0, limits.maxLineBytes) : part,
                    lineOffset
                  )
                ) {
                  done = true;
                  break read;
                }
              }
              if (carry.length > limits.maxLineBytes) {
                carry = carry.slice(0, limits.maxLineBytes);
                overflow = true;
              }
              if (scanned >= limits.maxScanBytes) {
                flag('limit');
                done = true;
                break;
              }
              if (check()) {
                done = true;
                break;
              }
            }
            if (!done && carry.length > 0 && !overflow) handleLine(carry, offset);
          } catch {
            if (signal.aborted) throw new ReaderError('CANCELLED', 499);
            if (deadline.aborted) {
              flag('timeout');
              done = true;
            } else {
              flag('source-unavailable');
            }
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
          deadline.removeEventListener('abort', onAbort);
          stream?.destroy();
          await handle?.close().catch(() => undefined);
        }
        if (done) break;
      }

      if (auth) {
        const countRecord: LogRecord = {
          id: createHash('sha256')
            .update(`auth-count|${source.id}|${query.from}|${query.to}|${authCount}`)
            .digest('hex'),
          occurredAt: query.to,
          sourceId: source.id,
          unit: source.id,
          severity: 'info',
          message: `auth lines in window: ${authCount}`,
          self: false
        };
        records.push(countRecord);
      }
    }

    stats.lastScannedBytes = scanned;
    if (signal.aborted) throw new ReaderError('CANCELLED', 499);
    records.sort((a, b) =>
      a.occurredAt === b.occurredAt ? (a.id < b.id ? -1 : 1) : a.occurredAt < b.occurredAt ? -1 : 1
    );
    return {
      records,
      gaps: [],
      nextCursor: null,
      scanned: { from: query.from, to: query.to },
      partial: reason !== null,
      reason
    };
  }

  return {
    stats,
    async query({ query, principal, signal }) {
      const plan = validate(query);
      const key =
        principal.kind === 'platform_staff' ? `ps:${principal.authUid}` : `ou:${principal.userId}`;
      if (active >= limits.globalConcurrency || activePrincipals.size >= limits.globalConcurrency) {
        throw new ReaderError('READER_BUSY', 429);
      }
      if (activePrincipals.has(key)) throw new ReaderError('READER_BUSY', 429);
      active += 1;
      activePrincipals.add(key);
      try {
        return await runQuery(query, plan, signal);
      } finally {
        active -= 1;
        activePrincipals.delete(key);
      }
    }
  };
}

/* ------------------------------------------ socket ------------------------------------------ */

const principalSchema = z.union([
  z
    .object({
      kind: z.literal('platform_staff'),
      authUid: z.string().min(1).max(128),
      sessionRef: z.string().min(1).max(128)
    })
    .strict(),
  z
    .object({
      kind: z.literal('ops_user'),
      userId: z.string().min(1).max(128),
      sessionId: z.string().min(1).max(128)
    })
    .strict()
]);
const querySchema = z
  .object({
    sourceIds: z.array(z.string().max(128)).max(64),
    from: z.string().max(40),
    to: z.string().max(40),
    term: z
      .string()
      .max(TERM_MAX_CHARS + 1)
      .optional(),
    requestId: z
      .string()
      .max(REQUEST_ID_MAX_CHARS + 1)
      .optional(),
    issueId: z.string().max(128).optional(),
    after: z.string().max(512).optional(),
    limit: z.number().optional(),
    layer: z.enum(['indexed', 'source'])
  })
  .strict();
const frameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('query'),
      id: z.string().min(1).max(128),
      principal: principalSchema,
      query: querySchema
    })
    .strict(),
  z.object({ type: z.literal('cancel'), id: z.string().min(1).max(128) }).strict()
]);

const MAX_FRAME_BYTES = 65_536 + 4096;

export async function createReaderServer(options: {
  reader: Pick<SourceReader, 'query'>;
  socketPath: string;
}): Promise<{ close(): Promise<void> }> {
  if (existsSync(options.socketPath) && lstatSync(options.socketPath).isSocket()) {
    unlinkSync(options.socketPath);
  }
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const controllers = new Map<string, AbortController>();
    let buffer = '';
    const send = (value: unknown) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
    };
    socket.on('close', () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
    });
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_FRAME_BYTES && !buffer.includes('\n')) {
        socket.destroy();
        return;
      }
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const text = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        let frame: z.infer<typeof frameSchema>;
        try {
          frame = frameSchema.parse(JSON.parse(text));
        } catch {
          socket.destroy();
          return;
        }
        if (frame.type === 'cancel') {
          controllers.get(frame.id)?.abort();
          continue;
        }
        if (controllers.has(frame.id)) continue;
        const controller = new AbortController();
        controllers.set(frame.id, controller);
        options.reader
          .query({
            query: frame.query as LogQuery,
            principal: frame.principal,
            signal: controller.signal
          })
          .then((page) => send({ id: frame.id, page }))
          .catch((error: unknown) => {
            const known =
              error instanceof ReaderError ? error : new ReaderError('READER_FAILED', 500);
            send({ id: frame.id, error: { code: known.code, status: known.status } });
          })
          .finally(() => controllers.delete(frame.id));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socketPath, resolve);
  });
  await chmod(options.socketPath, 0o660);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      })
  };
}

export function querySourceLogs(
  input: { query: LogQuery; principal: OpsPrincipalRef; signal: AbortSignal },
  options: { socketPath?: string } = {}
): Promise<LogQueryPage> {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const socket = net.connect(options.socketPath ?? READER_SOCKET_PATH);
    let settled = false;
    let buffer = '';
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener('abort', onAbort);
      socket.destroy();
      action();
    };
    const onAbort = () => {
      try {
        socket.write(`${JSON.stringify({ type: 'cancel', id })}\n`);
      } catch {
        /* peer already gone */
      }
      finish(() => reject(new ReaderError('CANCELLED', 499)));
    };
    if (input.signal.aborted) {
      socket.destroy();
      reject(new ReaderError('CANCELLED', 499));
      return;
    }
    input.signal.addEventListener('abort', onAbort);
    socket.once('connect', () => {
      socket.write(
        `${JSON.stringify({ type: 'query', id, principal: input.principal, query: input.query })}\n`
      );
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as {
          id: string;
          page?: LogQueryPage;
          error?: { code: string; status: number };
        };
        if (response.id !== id) return;
        if (response.page) finish(() => resolve(response.page as LogQueryPage));
        else
          finish(() =>
            reject(
              new ReaderError(
                response.error?.code ?? 'READER_FAILED',
                response.error?.status ?? 500
              )
            )
          );
      } catch {
        finish(() => reject(new ReaderError('READER_PROTOCOL', 502)));
      }
    });
    socket.on('error', () => finish(() => reject(new ReaderError('READER_UNAVAILABLE', 503))));
    socket.on('close', () => finish(() => reject(new ReaderError('READER_UNAVAILABLE', 503))));
  });
}

export async function runReaderDaemon(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const manifestPath = environment.OPS_LOG_SOURCE_MANIFEST?.trim();
  if (!manifestPath) throw new Error('LOG_READER_CONFIG: OPS_LOG_SOURCE_MANIFEST is required');
  const socketPath = environment.OPS_LOG_READER_SOCKET?.trim() || READER_SOCKET_PATH;
  const reader = createSourceReader({ sources: loadSourceManifest(manifestPath) });
  const server = await createReaderServer({ reader, socketPath });
  for (const name of ['SIGTERM', 'SIGINT'] as const) {
    process.once(name, () => {
      void server.close().then(() => process.exit(0));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReaderDaemon().catch((error: unknown) => {
    process.stderr.write(
      `logagent reader failed: ${error instanceof Error ? error.message : 'unknown'}\n`
    );
    process.exitCode = 1;
  });
}
