import { readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';

import type { LogSourceAllowlist } from '../modules/logs/logBatchRoutes.js';

export type LogBatchRuntimeInput = {
  secret: () => Promise<string | null>;
  sources: LogSourceAllowlist;
  readFreeBytes: () => Promise<number>;
};

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Minimal source manifest: {"sources":[{"id":"nginx-access","redaction":"standard"|"strict"}]}.
 * Anything else (missing file, bad shape, duplicate id) throws, so the receiver never starts
 * with an allowlist nobody reviewed.
 */
export function loadLogSourceAllowlist(path: string): LogSourceAllowlist {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { sources?: unknown };
  if (!Array.isArray(parsed.sources) || parsed.sources.length === 0) {
    throw new Error('OPS_LOG_SOURCE_MANIFEST has no sources');
  }
  const sources = new Map<string, { redaction: 'standard' | 'strict' }>();
  for (const entry of parsed.sources as Array<{ id?: unknown; redaction?: unknown }>) {
    const redaction = entry.redaction ?? 'standard';
    if (
      typeof entry.id !== 'string' ||
      entry.id.length === 0 ||
      entry.id.length > 128 ||
      (redaction !== 'standard' && redaction !== 'strict') ||
      sources.has(entry.id)
    ) {
      throw new Error('OPS_LOG_SOURCE_MANIFEST is invalid');
    }
    sources.set(entry.id, { redaction });
  }
  return sources;
}

/** Current configured source inventory used by the broker's coverage response. */
export function readLogSourceIds(environment: Environment): readonly string[] {
  const manifestPath = environment.OPS_LOG_SOURCE_MANIFEST?.trim();
  if (!manifestPath) return [];
  return [...loadLogSourceAllowlist(manifestPath).keys()];
}

/**
 * The log receiver is mounted only when both the writer secret reference and the source manifest are
 * configured; otherwise POST /internal/v1/logs/batch does not exist (fail closed, flag stays OFF).
 */
export function readLogBatchRuntime(
  environment: Environment,
  resolveSecret: (reference: string) => Promise<string | null>
): LogBatchRuntimeInput | undefined {
  const reference = environment.OPS_LOG_WRITER_HMAC_REFERENCE?.trim();
  const manifestPath = environment.OPS_LOG_SOURCE_MANIFEST?.trim();
  if (!reference || !manifestPath) return undefined;
  const freePath = environment.OPS_LOG_FREE_BYTES_PATH?.trim() || '/';
  return {
    secret: () => resolveSecret(reference),
    sources: loadLogSourceAllowlist(manifestPath),
    readFreeBytes: async () => {
      const stats = await statfs(freePath);
      return Number(stats.bavail) * Number(stats.bsize);
    }
  };
}
