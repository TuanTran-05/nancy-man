import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, readFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, unlink, writeFile, lstat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  LOG_SEGMENT_MAX_BYTES,
  LOG_SEGMENT_MAX_RECORDS,
  type LogBatchAck,
  type LogCursor,
  type LogGap,
  type LogRecord,
  type LogSegment,
  type Severity
} from '../../../../packages/contracts/src/opsLogs.js';
import { signServerIngestRequest } from '../modules/ingest/hmac.js';
import { readLogQuota } from '../modules/logs/logQuota.js';
import { HAS_CONTROL_CHARS, redactLogMessage, stripLogControlChars } from './redact.js';
import { loadSourceManifest, type SourceSpec } from './sourceManifest.js';

/* ============================================================================================
 * Host log writer (OM-22). Reads the manifest sources (files by inode/device/byte, journal by
 * cursor + boot id), redacts BEFORE anything is spooled, and ships one segment per request to the
 * receiver (OM-21b). The durable cursor only moves on a durable ACK. Unknown losses are recorded as
 * gaps with `count: null`, never as 0. The spool has its own cap (OPS_LOG_SPOOL_BYTES) and never
 * borrows the receiver's spill allowance.
 * ============================================================================================ */

const MAX_MESSAGE_CHARS = 8192;
const TRUNCATED_SUFFIX = ' …[truncated]';
const DEFAULT_MAX_LINE_BYTES = 65_536;
const DEFAULT_READ_WINDOW_BYTES = 1_048_576;
const GATHER_BYTES_CAP = 4_194_304;
const MAX_CONTINUATION_LINES = 50;
const AUTH_MAX_LINES = 5000;
const MIN_READ_BYTES = 1024;
const COMPRESSED = /\.(?:gz|xz|zst|bz2|zip)$/u;

/* ---------------------------------- journal abstraction ---------------------------------- */

export type JournalEntry = {
  cursor: string;
  bootId: string;
  /** __REALTIME_TIMESTAMP, microseconds since epoch, decimal string. */
  realtimeUs: string;
  unit: string;
  priority: number;
  message: string;
};

export type JournalReader = {
  read(input: {
    units: readonly string[];
    includeKernel: boolean;
    identifiers?: readonly string[];
    cursor: string | null;
    limit: number;
    signal: AbortSignal;
  }): Promise<{ cursorFound: boolean; entries: readonly JournalEntry[] }>;
};

export type ReaderDeps = {
  now?: () => Date;
  journal?: JournalReader;
  maxRecords?: number;
  maxSegmentBytes?: number;
  maxLineBytes?: number;
  readWindowBytes?: number;
};

type ResolvedDeps = Required<Omit<ReaderDeps, 'journal'>> & { journal?: JournalReader | undefined };

function resolveDeps(deps: ReaderDeps | undefined): ResolvedDeps {
  return {
    now: deps?.now ?? (() => new Date()),
    journal: deps?.journal,
    maxRecords: Math.min(deps?.maxRecords ?? LOG_SEGMENT_MAX_RECORDS, LOG_SEGMENT_MAX_RECORDS),
    maxSegmentBytes: Math.min(
      deps?.maxSegmentBytes ?? LOG_SEGMENT_MAX_BYTES - 4096,
      LOG_SEGMENT_MAX_BYTES - 4096
    ),
    maxLineBytes: deps?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
    readWindowBytes: deps?.readWindowBytes ?? DEFAULT_READ_WINDOW_BYTES
  };
}

/* ------------------------------------- shared helpers ------------------------------------- */

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function cursorKey(cursor: LogCursor): string {
  return cursor.kind === 'journal'
    ? `journal:${cursor.bootId}:${cursor.value}`
    : `file:${cursor.device}:${cursor.inode}:${cursor.generation}:${cursor.byteOffset}`;
}

function segmentId(sourceId: string, from: LogCursor, to: LogCursor): string {
  return sha256(`${sourceId}\n${cursorKey(from)}\n${cursorKey(to)}`);
}

function cutSurrogate(value: string): string {
  const last = value.charCodeAt(value.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? value.slice(0, -1) : value;
}

/** Strip → redact → cap. Redaction runs on the full (≤64 KiB) line, so a cut can never expose a secret. */
function sanitizeMessage(raw: string, source: SourceSpec, alreadyTruncated: boolean): string {
  const redacted = redactLogMessage(raw, source.redaction ?? 'standard');
  if (!alreadyTruncated && redacted.length <= MAX_MESSAGE_CHARS) return redacted;
  return `${cutSurrogate(redacted.slice(0, MAX_MESSAGE_CHARS - TRUNCATED_SUFFIX.length))}${TRUNCATED_SUFFIX}`;
}

function binaryMarker(bytes: number): string {
  return `[binary data omitted ${bytes} bytes]`;
}

function looksBinary(buffer: Buffer, text: string): boolean {
  if (buffer.includes(0)) return true;
  if (text.length === 0) return false;
  let bad = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0xfffd || (code < 0x20 && code !== 0x09)) bad += 1;
  }
  return bad / text.length > 0.2;
}

const LEVELS: Array<[RegExp, Severity]> = [
  [/^(?:critical|crit|fatal|emerg|emergency|alert)$/iu, 'critical'],
  [/^(?:error|err)$/iu, 'error'],
  [/^(?:warning|warn)$/iu, 'warning'],
  [/^notice$/iu, 'notice'],
  [/^info$/iu, 'info'],
  [/^(?:debug|trace)$/iu, 'debug']
];
const LEVEL_WORD =
  /\b(critical|crit|fatal|emerg|emergency|alert|error|err|warning|warn|notice|info|debug|trace)\b/iu;

function levelToSeverity(word: string): Severity | null {
  for (const [pattern, severity] of LEVELS) if (pattern.test(word)) return severity;
  return null;
}

function priorityToSeverity(priority: number): Severity {
  if (priority <= 2) return 'critical';
  if (priority === 3) return 'error';
  if (priority === 4) return 'warning';
  if (priority === 5) return 'notice';
  if (priority === 7) return 'debug';
  return 'info';
}

const TIME_PREFIX =
  /^\[?(\d{4})[-/](\d{2})[-/](\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})?\]?/u;

function parseTimestamp(text: string): Date | null {
  const match = TIME_PREFIX.exec(text);
  if (!match) return null;
  const zone = match[6] ?? 'Z';
  const normalisedZone = /^[+-]\d{4}$/u.test(zone) ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  const date = new Date(
    `${match[1]}-${match[2]}-${match[3]}T${match[4]}${match[5] ?? ''}${normalisedZone}`
  );
  return Number.isFinite(date.getTime()) ? date : null;
}

function safeIso(date: Date | null, fallback: Date): string {
  const value = date && Number.isFinite(date.getTime()) ? date : fallback;
  return value.toISOString();
}

type LineFacts = { severity: Severity; occurredAt: Date | null; requestId?: string };

function lineFacts(text: string): LineFacts {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') && trimmed.trimEnd().endsWith('}')) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      const rawTime = [json.at, json.time, json.timestamp, json.ts].find(
        (v) => typeof v === 'string'
      );
      const level = [json.level, json.severity].find((v) => typeof v === 'string') as
        | string
        | undefined;
      const status = Number(json.status);
      let severity: Severity = 'info';
      if (level && levelToSeverity(level)) severity = levelToSeverity(level)!;
      else if (status >= 500) severity = 'error';
      else if (status >= 400) severity = 'warning';
      const request = typeof json.request_id === 'string' ? json.request_id : undefined;
      return {
        severity,
        occurredAt:
          typeof rawTime === 'string' ? (parseTimestamp(rawTime) ?? new Date(rawTime)) : null,
        ...(request && request.length <= 128 && !HAS_CONTROL_CHARS.test(request)
          ? { requestId: request }
          : {})
      };
    } catch {
      /* fall through to plain text */
    }
  }
  const word = LEVEL_WORD.exec(text.slice(0, 256))?.[1];
  const request = /\bREQ_[A-Za-z0-9]{1,100}\b/u.exec(text)?.[0];
  return {
    severity: (word && levelToSeverity(word)) || 'info',
    occurredAt: parseTimestamp(text),
    ...(request ? { requestId: request } : {})
  };
}

/* -------------------------------------- auth aggregation -------------------------------------- */

type AuthClass = 'ssh-accepted' | 'ssh-failed' | 'sudo-command' | 'sudo-failed';

function classifyAuth(text: string): AuthClass | null {
  if (/\bAccepted (?:publickey|password|keyboard-interactive|hostbased|gssapi)/iu.test(text))
    return 'ssh-accepted';
  if (/\bCOMMAND=/u.test(text)) return 'sudo-command';
  if (/NOT in sudoers|incorrect password attempt/iu.test(text)) return 'sudo-failed';
  if (/authentication failure/iu.test(text))
    return /sudo/iu.test(text) ? 'sudo-failed' : 'ssh-failed';
  if (
    /\bFailed (?:password|publickey|keyboard-interactive|none)|\bInvalid user\b|authenticating user|maximum authentication attempts/iu.test(
      text
    )
  )
    return 'ssh-failed';
  return null;
}

/** Per-minute class counts only: no user names, addresses, commands or raw lines survive. */
class AuthAggregator {
  private readonly counts = new Map<string, number>();
  add(text: string, at: Date): void {
    const klass = classifyAuth(text);
    if (!klass || !Number.isFinite(at.getTime())) return;
    const minute = new Date(Math.floor(at.getTime() / 60_000) * 60_000).toISOString();
    const key = `${minute}|${klass}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }
  records(source: SourceSpec, from: LogCursor, to: LogCursor): LogRecord[] {
    return [...this.counts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, count]) => {
        const [minute, klass] = key.split('|') as [string, AuthClass];
        return {
          id: sha256(`${source.id}\nauth\n${key}\n${cursorKey(from)}\n${cursorKey(to)}`),
          occurredAt: minute,
          sourceId: source.id,
          unit: 'auth',
          severity: klass.endsWith('failed') ? 'notice' : 'info',
          message: `auth-count class=${klass} count=${count}`,
          self: false
        } satisfies LogRecord;
      });
  }
}

/* ------------------------------------------ file source ------------------------------------------ */

type RawLine = {
  bytes: Buffer;
  total: number;
  start: bigint;
  end: bigint;
  truncated: boolean;
  device: string;
  inode: string;
  generation: number;
};

type Position = {
  path: string;
  device: string;
  inode: string;
  offset: bigint;
  generation: number;
  /** A rotated file will not grow any more: an unterminated tail is a complete line. */
  rotated: boolean;
  mtimeNs: bigint;
};

type FileSource = Extract<SourceSpec, { kind: 'file' }>;

async function statSafe(path: string, source: FileSource) {
  try {
    const stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('SOURCE_NOT_A_REGULAR_FILE');
    if (stat.uid !== BigInt(source.ownerUid)) throw new Error('SOURCE_OWNER_MISMATCH');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function rotatedFiles(source: FileSource) {
  const names = await readdir(source.rotationDir).catch(() => [] as string[]);
  const found: Array<{
    path: string;
    device: string;
    inode: string;
    mtimeNs: bigint;
    compressed: boolean;
  }> = [];
  for (const name of names) {
    if (!name.startsWith(source.rotationPrefix) || join(source.rotationDir, name) === source.path)
      continue;
    const path = join(source.rotationDir, name);
    const stat = await statSafe(path, source).catch(() => null);
    if (stat)
      found.push({
        path,
        device: String(stat.dev),
        inode: String(stat.ino),
        mtimeNs: stat.mtimeNs,
        compressed: COMPRESSED.test(name)
      });
  }
  return found;
}

async function readWindow(
  position: Position,
  window: number,
  maxLine: number
): Promise<{ lines: RawLine[]; eof: boolean; bytes: number }> {
  const handle = await open(position.path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const size = (await handle.stat({ bigint: true })).size;
    if (position.offset >= size) return { lines: [], eof: true, bytes: 0 };
    const length = Number(
      size - position.offset < BigInt(window) ? size - position.offset : BigInt(window)
    );
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, Number(position.offset));
    const data = buffer.subarray(0, bytesRead);
    const reachedEof = position.offset + BigInt(bytesRead) >= size;
    const lines: RawLine[] = [];
    let cursor = 0;
    const push = (end: number, consumedEnd: number, newlineWidth: number) => {
      const body = data.subarray(cursor, end - newlineWidth);
      const trimmed =
        body.length > 0 && body[body.length - 1] === 0x0d ? body.subarray(0, -1) : body;
      lines.push({
        bytes: trimmed.subarray(0, maxLine),
        total: trimmed.length,
        start: position.offset + BigInt(cursor),
        end: position.offset + BigInt(consumedEnd),
        truncated: trimmed.length > maxLine,
        device: position.device,
        inode: position.inode,
        generation: position.generation
      });
      cursor = consumedEnd;
    };
    for (let index = data.indexOf(0x0a, cursor); index !== -1; index = data.indexOf(0x0a, cursor)) {
      push(index + 1, index + 1, 1);
    }
    if (cursor < data.length) {
      const tailIsWholeWindow = data.length - cursor >= window;
      if ((position.rotated && reachedEof) || tailIsWholeWindow) push(data.length, data.length, 0);
    }
    return { lines, eof: reachedEof, bytes: data.length };
  } finally {
    await handle.close();
  }
}

type Group = {
  lines: RawLine[];
  binary: boolean;
  text: string;
  truncated: boolean;
  /** A private-key block that has not reached its END line yet. */
  openKey: boolean;
};

const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/u;
const MAX_KEY_BLOCK_LINES = 200;

function decodeLine(line: RawLine): { text: string; binary: boolean } {
  const text = line.bytes.toString('utf8');
  return looksBinary(line.bytes, text)
    ? { text: binaryMarker(line.total), binary: true }
    : { text, binary: false };
}

/**
 * Logical records: indented lines continue the previous record (bounded), and a PEM private-key
 * block is kept in ONE record so the redaction sees BEGIN..END together instead of leaking the body.
 */
function groupLines(lines: RawLine[], multiline: boolean): Group[] {
  const groups: Group[] = [];
  for (const line of lines) {
    const { text, binary } = decodeLine(line);
    const previous = groups[groups.length - 1];
    if (previous?.openKey && !binary) {
      previous.lines.push(line);
      previous.text = `${previous.text}\n${text}`;
      previous.truncated = previous.truncated || line.truncated;
      if (KEY_END.test(text) || previous.lines.length >= MAX_KEY_BLOCK_LINES)
        previous.openKey = false;
      continue;
    }
    const continuation =
      multiline &&
      !binary &&
      /^[ \t]/u.test(text) &&
      previous &&
      !previous.binary &&
      previous.lines.length <= MAX_CONTINUATION_LINES;
    if (continuation && previous) {
      previous.lines.push(line);
      previous.text = `${previous.text}\n${text}`;
      previous.truncated = previous.truncated || line.truncated;
    } else {
      groups.push({
        lines: [line],
        binary,
        text,
        truncated: line.truncated,
        openKey: !binary && KEY_BEGIN.test(text) && !KEY_END.test(text)
      });
    }
  }
  return groups;
}

function recordSize(record: LogRecord): number {
  return Buffer.byteLength(JSON.stringify(record)) + 1;
}

async function readFileSegment(
  source: FileSource,
  cursor: LogCursor | null,
  signal: AbortSignal,
  deps: ResolvedDeps
): Promise<LogSegment | null> {
  const now = deps.now();
  const file = cursor?.kind === 'file' ? cursor : null;
  const current = await statSafe(source.path, source);
  let gap: LogGap | undefined;
  let position: Position;
  const asPosition = (
    path: string,
    stat: { dev: bigint; ino: bigint; mtimeNs: bigint },
    offset: bigint,
    generation: number,
    rotated: boolean
  ): Position => ({
    path,
    device: String(stat.dev),
    inode: String(stat.ino),
    offset,
    generation,
    rotated,
    mtimeNs: stat.mtimeNs
  });

  if (!file) {
    if (!current) return null;
    position = asPosition(source.path, current, 0n, 0, false);
  } else if (current && String(current.dev) === file.device && String(current.ino) === file.inode) {
    if (current.size < BigInt(file.byteOffset)) {
      // copytruncate: same inode, smaller file. Whatever was written between our last read and the
      // truncation is unknowable.
      gap = {
        sourceId: source.id,
        from: file,
        to: {
          kind: 'file',
          device: file.device,
          inode: file.inode,
          byteOffset: '0',
          generation: file.generation + 1
        },
        observedAt: now.toISOString(),
        count: null,
        reason: 'source-rotated'
      };
      position = asPosition(source.path, current, 0n, file.generation + 1, false);
    } else {
      position = asPosition(source.path, current, BigInt(file.byteOffset), file.generation, false);
    }
  } else {
    const old = (await rotatedFiles(source)).find(
      (f) => f.device === file.device && f.inode === file.inode
    );
    if (old) {
      position = {
        path: old.path,
        device: old.device,
        inode: old.inode,
        offset: BigInt(file.byteOffset),
        generation: file.generation,
        rotated: true,
        mtimeNs: old.mtimeNs
      };
    } else if (!current) {
      return null;
    } else {
      gap = {
        sourceId: source.id,
        from: file,
        to: {
          kind: 'file',
          device: String(current.dev),
          inode: String(current.ino),
          byteOffset: '0',
          generation: file.generation + 1
        },
        observedAt: now.toISOString(),
        count: null,
        reason: 'source-rotated'
      };
      position = asPosition(source.path, current, 0n, file.generation + 1, false);
    }
  }

  const from: LogCursor = file ?? {
    kind: 'file',
    device: position.device,
    inode: position.inode,
    byteOffset: '0',
    generation: 0
  };
  const auth = source.mode === 'auth_counts';
  const lineLimit = auth ? AUTH_MAX_LINES : deps.maxRecords * 2 + 2;
  const lines: RawLine[] = [];
  let gathered = 0;
  for (;;) {
    if (signal.aborted) return null;
    const window = await readWindow(position, deps.readWindowBytes, deps.maxLineBytes);
    lines.push(...window.lines);
    gathered += window.bytes;
    const lastLine = window.lines[window.lines.length - 1];
    if (lastLine) position = { ...position, offset: lastLine.end };
    if (lines.length >= lineLimit || gathered >= GATHER_BYTES_CAP) break;
    if (!window.eof) continue;
    if (!position.rotated) break;
    // finished a rotated file: move on to the next rotated file that is newer, then the live one
    const siblings = (await rotatedFiles(source))
      .filter(
        (f) =>
          f.mtimeNs > position.mtimeNs &&
          !(f.device === position.device && f.inode === position.inode)
      )
      .sort((a, b) => (a.mtimeNs < b.mtimeNs ? -1 : 1));
    const nextRotated = siblings[0];
    if (nextRotated) {
      if (nextRotated.compressed) {
        gap ??= {
          sourceId: source.id,
          from: file ?? from,
          to: {
            kind: 'file',
            device: nextRotated.device,
            inode: nextRotated.inode,
            byteOffset: '0',
            generation: position.generation + 1
          },
          observedAt: now.toISOString(),
          count: null,
          reason: 'source-rotated'
        };
        position = {
          ...position,
          path: nextRotated.path,
          device: nextRotated.device,
          inode: nextRotated.inode,
          offset: BigInt(Number.MAX_SAFE_INTEGER),
          generation: position.generation + 1,
          mtimeNs: nextRotated.mtimeNs
        };
        continue;
      }
      position = {
        path: nextRotated.path,
        device: nextRotated.device,
        inode: nextRotated.inode,
        offset: 0n,
        generation: position.generation + 1,
        rotated: true,
        mtimeNs: nextRotated.mtimeNs
      };
      continue;
    }
    const live = await statSafe(source.path, source);
    if (!live) break;
    position = asPosition(source.path, live, 0n, position.generation + 1, false);
  }
  if (lines.length === 0) return null;

  const endCursor = (line: RawLine): LogCursor => ({
    kind: 'file',
    device: line.device,
    inode: line.inode,
    byteOffset: String(line.end),
    generation: line.generation
  });
  const unit = basename(source.path).slice(0, 256);
  const self = /edutrack-ops/u.test(source.path);

  if (auth) {
    const aggregator = new AuthAggregator();
    for (const line of lines) {
      const text = line.bytes.toString('utf8');
      aggregator.add(text, parseTimestamp(text) ?? now);
    }
    const to = endCursor(lines[lines.length - 1]!);
    const records = aggregator.records(source, from, to).slice(0, deps.maxRecords);
    return finishSegment(source, from, to, records, gap);
  }

  const groups = groupLines(lines, true);
  // an unfinished private-key block waits for its END line instead of being shipped half-redacted
  if (groups[groups.length - 1]?.openKey && !position.rotated) groups.pop();
  if (groups.length === 0) return null;
  const records: LogRecord[] = [];
  let used = 0;
  let to: LogCursor = from;
  const header = Buffer.byteLength(
    JSON.stringify({
      segmentId: '0'.repeat(64),
      sourceId: source.id,
      from,
      to: endCursor(lines[0]!),
      records: [],
      ...(gap ? { gap } : {})
    })
  );
  for (const group of groups) {
    const first = group.lines[0]!;
    const facts = lineFacts(group.text);
    const record: LogRecord = {
      id: sha256(
        `${source.id}\nfile\n${first.device}:${first.inode}:${first.generation}:${first.start}`
      ),
      occurredAt: safeIso(facts.occurredAt, now),
      sourceId: source.id,
      unit: unit.length > 0 ? stripLogControlChars(unit) || 'file' : 'file',
      severity: group.binary ? 'info' : facts.severity,
      message: group.binary ? group.text : sanitizeMessage(group.text, source, group.truncated),
      ...(facts.requestId && !group.binary ? { requestId: facts.requestId } : {}),
      self
    };
    const size = recordSize(record);
    if (
      records.length > 0 &&
      (records.length >= deps.maxRecords || header + used + size + 256 > deps.maxSegmentBytes)
    )
      break;
    records.push(record);
    used += size;
    to = endCursor(group.lines[group.lines.length - 1]!);
  }
  return finishSegment(source, from, to, records, gap);
}

function finishSegment(
  source: SourceSpec,
  from: LogCursor,
  to: LogCursor,
  records: LogRecord[],
  gap: LogGap | undefined
): LogSegment {
  return {
    segmentId: segmentId(source.id, from, to),
    sourceId: source.id,
    from,
    to,
    records,
    ...(gap ? { gap } : {})
  };
}

/* ----------------------------------------- journal source ----------------------------------------- */

type JournalSource = Extract<SourceSpec, { kind: 'journal' }>;

async function readJournalSegment(
  source: JournalSource,
  cursor: LogCursor | null,
  signal: AbortSignal,
  deps: ResolvedDeps
): Promise<LogSegment | null> {
  if (!deps.journal) throw new Error('JOURNAL_READER_MISSING');
  const now = deps.now();
  const known = cursor?.kind === 'journal' ? cursor : null;
  const auth = source.mode === 'auth_counts';
  const result = await deps.journal.read({
    units: source.units,
    includeKernel: source.includeKernel,
    ...(auth ? { identifiers: ['sshd', 'sudo'] } : {}),
    cursor: known?.value ?? null,
    limit: auth ? AUTH_MAX_LINES : deps.maxRecords,
    signal
  });
  const entries = result.entries;
  if (entries.length === 0) return null;
  const cursorOf = (entry: JournalEntry): LogCursor => ({
    kind: 'journal',
    bootId: entry.bootId,
    value: entry.cursor
  });
  const from = known ?? cursorOf(entries[0]!);
  let gap: LogGap | undefined;
  if (known && !result.cursorFound) {
    // The position we were waiting at is gone (vacuum/rotation): what lay in between is unknowable.
    gap = {
      sourceId: source.id,
      from: known,
      to: cursorOf(entries[0]!),
      observedAt: now.toISOString(),
      count: null,
      reason: 'journal-vacuum'
    };
  }
  const occurredOf = (entry: JournalEntry): Date => {
    try {
      return new Date(Number(BigInt(entry.realtimeUs) / 1000n));
    } catch {
      return now;
    }
  };

  if (auth) {
    const aggregator = new AuthAggregator();
    for (const entry of entries) aggregator.add(entry.message, occurredOf(entry));
    const to = cursorOf(entries[entries.length - 1]!);
    return finishSegment(
      source,
      from,
      to,
      aggregator.records(source, from, to).slice(0, deps.maxRecords),
      gap
    );
  }

  const records: LogRecord[] = [];
  let used = 0;
  let to: LogCursor = from;
  const header = Buffer.byteLength(
    JSON.stringify({
      segmentId: '0'.repeat(64),
      sourceId: source.id,
      from,
      to: cursorOf(entries[0]!),
      records: [],
      ...(gap ? { gap } : {})
    })
  );
  for (const entry of entries) {
    const text = stripLogControlChars(entry.message);
    const facts = lineFacts(text);
    const unit = stripLogControlChars(entry.unit).slice(0, 256) || 'kernel';
    const record: LogRecord = {
      id: sha256(`${source.id}\njournal\n${entry.bootId}\n${entry.cursor}`),
      occurredAt: safeIso(occurredOf(entry), now),
      sourceId: source.id,
      unit,
      severity: priorityToSeverity(entry.priority),
      message: sanitizeMessage(entry.message, source, false),
      ...(facts.requestId ? { requestId: facts.requestId } : {}),
      self: unit.startsWith('edutrack-ops')
    };
    const size = recordSize(record);
    if (
      records.length > 0 &&
      (records.length >= deps.maxRecords || header + used + size + 256 > deps.maxSegmentBytes)
    )
      break;
    records.push(record);
    used += size;
    to = cursorOf(entry);
  }
  return finishSegment(source, from, to, records, gap);
}

/** One bounded segment after `cursor` (null = from the start), or null when nothing is readable. */
export async function readLogSegment(input: {
  source: SourceSpec;
  cursor: LogCursor | null;
  signal: AbortSignal;
  deps?: ReaderDeps;
}): Promise<LogSegment | null> {
  const deps = resolveDeps(input.deps);
  return input.source.kind === 'file'
    ? readFileSegment(input.source, input.cursor, input.signal, deps)
    : readJournalSegment(input.source, input.cursor, input.signal, deps);
}

/* ---------------------------------------- journalctl adapter ---------------------------------------- */

export type JournalctlRun = (
  args: readonly string[],
  options: { limit: number; signal: AbortSignal }
) => Promise<{ lines: string[]; code: number | null; stderr: string }>;

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return binaryMarker(value.length);
  return '';
}

export function createJournalctlReader(options: {
  run: JournalctlRun;
  sinceHours?: number;
}): JournalReader {
  return {
    async read(input) {
      const groups: string[][] = [];
      if (input.units.length > 0) groups.push(input.units.map((unit) => `_SYSTEMD_UNIT=${unit}`));
      if (input.identifiers && input.identifiers.length > 0)
        groups.push(input.identifiers.map((identifier) => `SYSLOG_IDENTIFIER=${identifier}`));
      if (input.includeKernel) groups.push(['_TRANSPORT=kernel']);
      const matches = groups.flatMap((group, index) => (index === 0 ? group : ['+', ...group]));
      const args = [
        '--output=json',
        '--no-pager',
        '--quiet',
        input.cursor ? `--cursor=${input.cursor}` : `--since=-${options.sinceHours ?? 24}h`,
        ...matches
      ];
      const wanted = input.limit + (input.cursor ? 1 : 0);
      const result = await options.run(args, { limit: wanted, signal: input.signal });
      if (result.code !== 0) throw new Error('JOURNALCTL_FAILED');
      const entries: JournalEntry[] = [];
      for (const line of result.lines) {
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof json.__CURSOR !== 'string' || typeof json._BOOT_ID !== 'string') continue;
        entries.push({
          cursor: json.__CURSOR,
          bootId: json._BOOT_ID,
          realtimeUs: String(json.__REALTIME_TIMESTAMP ?? '0'),
          unit: asText(json._SYSTEMD_UNIT) || asText(json.SYSLOG_IDENTIFIER) || 'kernel',
          priority: Number(json.PRIORITY ?? 6),
          message: asText(json.MESSAGE)
        });
      }
      const found = input.cursor === null || entries[0]?.cursor === input.cursor;
      const usable = input.cursor !== null && found ? entries.slice(1) : entries;
      return { cursorFound: found, entries: usable.slice(0, input.limit) };
    }
  };
}

/** Real process runner: fixed argument vector, no shell, stops reading after `limit` lines. */
export const runJournalctl: JournalctlRun = (args, { limit, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/journalctl', [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal
    });
    const lines: string[] = [];
    let stderr = '';
    let pending = '';
    let stoppedByLimit = false;
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2048);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      let newline = pending.indexOf('\n');
      while (newline !== -1 && !stoppedByLimit) {
        lines.push(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (lines.length >= limit) {
          stoppedByLimit = true;
          child.kill('SIGTERM');
        }
        newline = pending.indexOf('\n');
      }
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ lines, code: stoppedByLimit ? 0 : code, stderr }));
  });

/* ------------------------------------------- stores ------------------------------------------- */

export type CursorStore = {
  get: (id: string) => Promise<LogCursor | null>;
  advance: (id: string, ack: LogBatchAck) => Promise<void>;
};

export type SpoolEntry = { segment: LogSegment; bytes: number };
export type SpoolStore = {
  /** Oldest first. */
  list: () => Promise<SpoolEntry[]>;
  put: (segment: LogSegment) => Promise<number>;
  remove: (segmentId: string) => Promise<void>;
};

export function createMemoryCursorStore(): CursorStore {
  const cursors = new Map<string, LogCursor>();
  return {
    get: async (id) => cursors.get(id) ?? null,
    advance: async (id, ack) => {
      cursors.set(id, ack.committedThrough);
    }
  };
}

export function createMemorySpool(): SpoolStore {
  const entries: SpoolEntry[] = [];
  return {
    list: async () => [...entries],
    put: async (segment) => {
      const bytes = Buffer.byteLength(JSON.stringify(segment));
      entries.push({ segment, bytes });
      return bytes;
    },
    remove: async (id) => {
      const index = entries.findIndex((entry) => entry.segment.segmentId === id);
      if (index >= 0) entries.splice(index, 1);
    }
  };
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: 0o600 });
  const handle = await open(temporary, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

export function createFileCursorStore(directory: string): CursorStore {
  const path = join(directory, 'cursors.json');
  const load = async (): Promise<Record<string, LogCursor>> => {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, LogCursor>)
        : {};
    } catch {
      // Missing or corrupt: no checkpoint. Re-reading is safe (ids are deterministic), skipping is not.
      return {};
    }
  };
  return {
    get: async (id) => (await load())[id] ?? null,
    advance: async (id, ack) => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const all = await load();
      all[id] = ack.committedThrough;
      await writeAtomic(path, JSON.stringify(all));
    }
  };
}

let spoolSequence = 0;

export function createFileSpool(directory: string): SpoolStore {
  const ensure = () => mkdir(directory, { recursive: true, mode: 0o700 });
  return {
    list: async () => {
      await ensure();
      const names = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
      const entries: SpoolEntry[] = [];
      for (const name of names) {
        try {
          const text = await readFile(join(directory, name), 'utf8');
          entries.push({ segment: JSON.parse(text) as LogSegment, bytes: Buffer.byteLength(text) });
        } catch {
          // an unreadable spool file is skipped; its range is re-read from the durable cursor
        }
      }
      return entries;
    },
    put: async (segment) => {
      await ensure();
      spoolSequence += 1;
      const text = JSON.stringify(segment);
      const name = `${String(Date.now()).padStart(15, '0')}-${String(spoolSequence).padStart(8, '0')}-${segment.segmentId}.json`;
      await writeAtomic(join(directory, name), text);
      return Buffer.byteLength(text);
    },
    remove: async (id) => {
      await ensure();
      for (const name of await readdir(directory)) {
        if (name.endsWith(`-${id}.json`))
          await unlink(join(directory, name)).catch(() => undefined);
      }
    }
  };
}

/* ------------------------------------------- transport ------------------------------------------- */

export class LogTransportError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    options: { retryable: boolean; status?: number; retryAfterMs?: number }
  ) {
    super(message);
    this.name = 'LogTransportError';
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

export const LOG_BATCH_PATH = '/internal/v1/logs/batch';
export const LOG_WRITER_KEY_ID = 'ops-log-writer-v1';

function isAck(value: unknown): value is LogBatchAck {
  const ack = value as LogBatchAck | null;
  return (
    !!ack &&
    typeof ack === 'object' &&
    /^[0-9a-f]{64}$/u.test(String(ack.segmentId)) &&
    (ack.disposition === 'stored' || ack.disposition === 'dropped-recorded') &&
    !!ack.committedThrough &&
    typeof ack.committedThrough === 'object' &&
    typeof ack.storedCount === 'number'
  );
}

export function createHttpTransport(options: {
  baseUrl: string;
  secret: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => Date;
}): (segment: LogSegment) => Promise<LogBatchAck> {
  const url = new URL(options.baseUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('LOG_WRITER_TARGET_NOT_LOOPBACK');
  }
  const send = options.fetch ?? fetch;
  const clock = options.now ?? (() => new Date());
  return async (segment) => {
    const rawBody = JSON.stringify(segment);
    const timestamp = clock().toISOString();
    const nonce = randomBytes(16).toString('hex');
    const signature = signServerIngestRequest({
      method: 'POST',
      path: LOG_BATCH_PATH,
      timestamp,
      nonce,
      rawBody,
      secret: await options.secret()
    });
    let response: Response;
    try {
      response = await send(new URL(LOG_BATCH_PATH, url).toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ops-key-id': LOG_WRITER_KEY_ID,
          'x-ops-timestamp': timestamp,
          'x-ops-nonce': nonce,
          'x-ops-signature': signature
        },
        body: rawBody,
        signal: AbortSignal.timeout(15_000)
      });
    } catch {
      throw new LogTransportError('LOG_RECEIVER_UNREACHABLE', { retryable: true });
    }
    if (response.status === 200 || response.status === 202) {
      const body = (await response.json().catch(() => null)) as unknown;
      if (!isAck(body))
        throw new LogTransportError('LOG_ACK_MALFORMED', {
          retryable: true,
          status: response.status
        });
      return body;
    }
    const retryAfter = Number(response.headers.get('retry-after'));
    const retryable = response.status >= 500 || response.status === 429;
    throw new LogTransportError(`LOG_RECEIVER_${response.status}`, {
      retryable,
      status: response.status,
      ...(Number.isFinite(retryAfter) && retryAfter > 0
        ? { retryAfterMs: Math.min(retryAfter, 300) * 1000 }
        : {})
    });
  };
}

/* --------------------------------------------- loop --------------------------------------------- */

export type WriterStatus = {
  sourceId: string;
  state: 'ok' | 'degraded';
  reason: 'spool-full' | 'receiver-unavailable' | 'read-error' | null;
  spoolBytes: number;
};

export type WriterDeps = ReaderDeps & {
  pollMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  segmentBytes?: number;
  clockMs?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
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

export async function runLogWriter(input: {
  manifest: readonly SourceSpec[];
  checkpoint: CursorStore;
  transport: (segment: LogSegment) => Promise<LogBatchAck>;
  spoolBytes: number;
  signal: AbortSignal;
  spool?: SpoolStore;
  onStatus?: (status: WriterStatus) => void;
  deps?: WriterDeps;
}): Promise<void> {
  const deps = input.deps ?? {};
  const spool = input.spool ?? createMemorySpool();
  const pollMs = deps.pollMs ?? 1000;
  const baseMs = deps.backoffBaseMs ?? 1000;
  const maxMs = deps.backoffMaxMs ?? 60_000;
  const clockMs = deps.clockMs ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const segmentBytes = deps.segmentBytes ?? 262_144;
  const backoff = new Map<string, { until: number; failures: number }>();
  const lastStatus = new Map<string, string>();

  const report = (
    sourceId: string,
    state: WriterStatus['state'],
    reason: WriterStatus['reason'],
    spoolBytes: number
  ) => {
    const key = `${state}:${reason}`;
    if (lastStatus.get(sourceId) === key) return;
    lastStatus.set(sourceId, key);
    input.onStatus?.({ sourceId, state, reason, spoolBytes });
  };

  while (!input.signal.aborted) {
    for (const source of input.manifest) {
      if (input.signal.aborted) break;
      let reason: WriterStatus['reason'] = null;
      const entries = await spool.list();
      let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      let pending = entries.filter((entry) => entry.segment.sourceId === source.id);

      const trySend = async (): Promise<boolean> => {
        const head = pending[0];
        if (!head) return false;
        const state = backoff.get(source.id);
        if (state && clockMs() < state.until) {
          reason = 'receiver-unavailable';
          return false;
        }
        try {
          const ack = await input.transport(head.segment);
          if (ack.segmentId !== head.segment.segmentId) {
            throw new LogTransportError('LOG_ACK_SEGMENT_MISMATCH', { retryable: true });
          }
          await input.checkpoint.advance(source.id, ack);
          await spool.remove(head.segment.segmentId);
          total -= head.bytes;
          pending = pending.slice(1);
          backoff.delete(source.id);
          return true;
        } catch (error) {
          const failures = (backoff.get(source.id)?.failures ?? 0) + 1;
          const hinted = error instanceof LogTransportError ? error.retryAfterMs : undefined;
          const delay = Math.min(maxMs, hinted ?? baseMs * 2 ** (failures - 1));
          backoff.set(source.id, { until: clockMs() + delay, failures });
          reason = 'receiver-unavailable';
          return false;
        }
      };

      // 1. backlog first
      while (pending.length > 0 && (await trySend())) {
        /* keep draining */
      }
      // 2. read ahead of the spool tail while the spool has room
      try {
        for (;;) {
          if (input.signal.aborted) break;
          const remaining = input.spoolBytes - total;
          if (remaining < MIN_READ_BYTES) {
            reason = 'spool-full';
            break;
          }
          const tail = pending[pending.length - 1];
          const cursor = tail ? tail.segment.to : await input.checkpoint.get(source.id);
          const segment = await readLogSegment({
            source,
            cursor,
            signal: input.signal,
            deps: { ...deps, maxSegmentBytes: Math.min(segmentBytes, remaining) }
          });
          if (!segment) break;
          const bytes = Buffer.byteLength(JSON.stringify(segment));
          if (bytes > remaining) {
            reason = 'spool-full';
            break;
          }
          await spool.put(segment);
          total += bytes;
          pending = [...pending, { segment, bytes }];
          while (pending.length > 0 && (await trySend())) {
            /* keep draining */
          }
        }
      } catch {
        // I/O or journal failure: keep the offset, report, carry on with the other sources
        reason = reason ?? 'read-error';
        if (reason !== 'spool-full') reason = 'read-error';
      }
      report(source.id, reason ? 'degraded' : 'ok', reason, total);
    }
    if (input.signal.aborted) break;
    await sleep(pollMs, input.signal);
  }
}

/* ------------------------------------------- daemon ------------------------------------------- */

export type WriterConfig = {
  manifestPath: string;
  spoolBytes: number;
  stateDirectory: string;
  secretPath: string;
  baseUrl: string;
};

export function readWriterConfig(
  environment: Readonly<Record<string, string | undefined>>
): WriterConfig {
  const manifestPath = environment.OPS_LOG_SOURCE_MANIFEST?.trim();
  const stateDirectory = environment.STATE_DIRECTORY?.split(':')[0]?.trim();
  const credentials = environment.CREDENTIALS_DIRECTORY?.trim();
  if (!manifestPath) throw new Error('LOG_WRITER_CONFIG: OPS_LOG_SOURCE_MANIFEST is required');
  if (!stateDirectory) throw new Error('LOG_WRITER_CONFIG: STATE_DIRECTORY is required');
  if (!credentials) throw new Error('LOG_WRITER_CONFIG: CREDENTIALS_DIRECTORY is required');
  return {
    manifestPath,
    spoolBytes: readLogQuota(environment).spoolBytes,
    stateDirectory,
    secretPath: join(credentials, 'ops-log-writer-hmac'),
    baseUrl: environment.OPS_LOG_INGEST_URL?.trim() || 'http://127.0.0.1:3102'
  };
}

export async function runWriterDaemon(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = readWriterConfig(environment);
  const manifest = loadSourceManifest(config.manifestPath);
  const controller = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT'] as const) process.once(name, () => controller.abort());
  await runLogWriter({
    manifest,
    checkpoint: createFileCursorStore(join(config.stateDirectory, 'cursor')),
    spool: createFileSpool(join(config.stateDirectory, 'spool')),
    transport: createHttpTransport({
      baseUrl: config.baseUrl,
      secret: async () => readFileSync(config.secretPath, 'utf8').trim()
    }),
    spoolBytes: config.spoolBytes,
    signal: controller.signal,
    onStatus: (status) => {
      process.stdout.write(`${JSON.stringify({ event: 'logagent.status', ...status })}\n`);
    },
    deps: { journal: createJournalctlReader({ run: runJournalctl }) }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWriterDaemon().catch((error: unknown) => {
    process.stderr.write(
      `logagent writer failed: ${error instanceof Error ? error.message : 'unknown'}\n`
    );
    process.exitCode = 1;
  });
}
