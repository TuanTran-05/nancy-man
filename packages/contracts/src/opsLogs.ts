/**
 * P2 log pipeline wire types (ops-merge P2 "hợp đồng dữ liệu"). Shared by the writer, receiver,
 * reader, broker and BFF; the Platform copy lives in `shared/opsLogs.ts` and is checked against a
 * common fixture. Large numbers travel as decimal strings.
 */

/** ISO-8601 UTC instant, e.g. `2026-11-20T03:00:00.000Z`. */
export type IsoUtc = string;
/** Exactly 64 lowercase hex characters. */
export type Sha256Hex = string;
/** A source id from the loaded source manifest. */
export type SourceId = string;

export const LOG_SEVERITIES = ['debug', 'info', 'notice', 'warning', 'error', 'critical'] as const;
export type Severity = (typeof LOG_SEVERITIES)[number];

export type LogCursor =
  | { kind: 'journal'; bootId: string; value: string }
  | { kind: 'file'; device: string; inode: string; byteOffset: string; generation: number };

export type LogRecord = {
  id: Sha256Hex;
  occurredAt: IsoUtc;
  sourceId: SourceId;
  unit: string;
  severity: Severity;
  message: string;
  requestId?: string;
  release?: string;
  self: boolean;
};

export const LOG_GAP_REASONS = ['quota', 'spool-full', 'source-rotated', 'journal-vacuum'] as const;
export type LogGapReason = (typeof LOG_GAP_REASONS)[number];

/** `count: null` = not yet known; `to: null` = the gap is still open. */
export type LogGap = {
  sourceId: SourceId;
  from: LogCursor;
  to: LogCursor | null;
  observedAt: IsoUtc;
  count: number | null;
  reason: LogGapReason;
};

export type LogSegment = {
  segmentId: Sha256Hex;
  sourceId: SourceId;
  from: LogCursor;
  to: LogCursor;
  records: readonly LogRecord[];
  gap?: LogGap;
};

export const LOG_ACK_DISPOSITIONS = ['stored', 'dropped-recorded'] as const;
export type LogAckDisposition = (typeof LOG_ACK_DISPOSITIONS)[number];

export type LogBatchAck = {
  segmentId: Sha256Hex;
  disposition: LogAckDisposition;
  committedThrough: LogCursor;
  storedCount: number;
  gapCount: number | null;
};

/** One ingest request carries one segment: at most 1 MiB and 256 records. */
export const LOG_SEGMENT_MAX_BYTES = 1_048_576;
export const LOG_SEGMENT_MAX_RECORDS = 256;

export type LogQuery = {
  sourceIds: readonly SourceId[];
  from: IsoUtc;
  to: IsoUtc;
  term?: string;
  requestId?: string;
  issueId?: string;
  after?: string;
  limit?: number;
  layer: 'indexed' | 'source';
};

export type LogQueryPage = {
  records: readonly LogRecord[];
  gaps: readonly LogGap[];
  nextCursor: string | null;
  scanned: { from: IsoUtc; to: IsoUtc } | null;
  partial: boolean;
  reason: 'limit' | 'timeout' | 'source-unavailable' | null;
};

/** Fixed window used by the source overview metrics. */
export const LOG_SOURCE_COVERAGE_WINDOW_SECONDS = 60 * 60;

export type LogCoveragePartialReason =
  | 'cursor-unavailable'
  | 'dropped-count-unknown'
  | 'count-out-of-range'
  | 'lag-unavailable';

/** Source health computed by the broker over the preceding one-hour window. */
export type LogSourceCoverage = {
  sourceId: SourceId;
  lastIngestedAt: IsoUtc | null;
  lagSeconds: number | null;
  droppedCount: number | null;
  gapCount: number | null;
  partial: boolean;
  reason: LogCoveragePartialReason | null;
};

/** A source-scoped cursor delivered as the SSE id for reconnecting a live tail. */
export type LogTailQuery = { sourceId: SourceId; after?: string };

export type LogTailEvent =
  | { type: 'log'; record: LogRecord; cursor: string }
  | { type: 'gap'; gap: LogGap; cursor: string };

export type LogTailPage = { events: readonly LogTailEvent[]; nextCursor: string | null };

/** Events emitted by GET /logs/tail. Control reasons contain only stable safe codes. */
export type LogStreamEvent =
  | LogTailEvent
  | {
      type: 'control';
      code: 'opened' | 'session-ended' | 'stream-expired' | 'upstream-unavailable';
      reason?: string;
      cursor?: string;
    };

export const LOG_ISSUE_RELATIONS = ['merged', 'promoted'] as const;
export type LogIssueRelationKind = (typeof LOG_ISSUE_RELATIONS)[number];

/**
 * Relation between an indexed log and an issue (OM-25B). `merged` = the log joined an existing structured
 * event; `promoted` = the log created its own occurrence. Carries source provenance, never the message.
 */
export type LogIssueRelation = {
  logId: Sha256Hex;
  issueId: string;
  relation: LogIssueRelationKind;
  eventId: string;
  sourceId: SourceId;
  unit: string;
  severity: Severity;
  occurredAt: IsoUtc;
};
