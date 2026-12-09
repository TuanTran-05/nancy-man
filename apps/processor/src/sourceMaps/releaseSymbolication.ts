import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

import { SourceMapService } from './sourceMapService.js';

type MapQuery = { serviceName: string; release: string; generatedFile: string };
type StoredMap = { content: string; sha256: string };

const maximumMapBytes = 10 * 1024 * 1024;
const defaultReadTimeoutMs = 2_000;
const servicePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const releasePattern = /^[a-f0-9]{40}$/;
const generatedFilePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

function reportUnavailable(reason: string): void {
  // Fixed code + generic message: never forward object-store paths or map content to telemetry.
  captureOpsException(new Error(`Release source map unavailable: ${reason}`), {
    code: 'SOURCE_MAP_READ_FAILED',
    source: 'job',
    status: 500
  });
}

function withDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Symbolicates stacks using maps held only in the private object store (read via `readMap`).
 * Every failure (missing/corrupt/oversize map, read error, timeout, unsafe names) falls back to
 * the already-filtered generated frames; it never throws and never exposes map content.
 */
export function createProcessorSymbolicator(input: {
  readMap: (query: MapQuery) => Promise<StoredMap | null>;
  timeoutMs?: number;
}): { symbolicate: (query: { serviceName: string; release: string; stack?: string }) => Promise<{ stackFrames: string[] }> } {
  const timeoutMs = input.timeoutMs ?? defaultReadTimeoutMs;

  async function safeRead(query: MapQuery): Promise<StoredMap | null> {
    if (
      !servicePattern.test(query.serviceName) ||
      !releasePattern.test(query.release) ||
      !generatedFilePattern.test(query.generatedFile)
    ) {
      return null;
    }
    try {
      const result = await withDeadline(input.readMap(query), timeoutMs);
      if (result === 'timeout') {
        reportUnavailable('read timed out');
        return null;
      }
      if (!result) return null;
      if (Buffer.byteLength(result.content, 'utf8') > maximumMapBytes) {
        reportUnavailable('map exceeds size limit');
        return null;
      }
      try {
        const parsed: unknown = JSON.parse(result.content);
        if ((parsed as { version?: unknown } | null)?.version !== 3) throw new Error('not v3');
      } catch {
        reportUnavailable('map is not a valid version 3 source map');
        return null;
      }
      return result;
    } catch {
      reportUnavailable('read failed');
      return null;
    }
  }

  const service = new SourceMapService({ find: safeRead });
  return {
    async symbolicate(query) {
      try {
        const { stackFrames } = await service.symbolicate(query);
        return { stackFrames };
      } catch {
        reportUnavailable('symbolication failed');
        return { stackFrames: [] };
      }
    }
  };
}
