// Shared log contract types (P2 "Thứ tự và hợp đồng dữ liệu").
// NOTE (OM-25): minimal subset needed by promoteLogIssue. OM-21 owns the full file; TL merges on integration.
export type IsoUtc = string;
export type Sha256Hex = string;
export type SourceId = string;
export type Severity = 'debug' | 'info' | 'notice' | 'warning' | 'error' | 'critical';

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
