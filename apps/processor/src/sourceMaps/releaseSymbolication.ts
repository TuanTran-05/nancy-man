import { captureOpsException, isProcessorSelfCapture } from '../telemetry/runtimeTelemetry.js';

import { SourceMapService } from './sourceMapService.js';

type MapQuery = { serviceName: string; release: string; generatedFile: string };
type StoredMap = { content: string; sha256: string };
type SymbolicationStatus = 'symbolicated' | 'unavailable' | 'checksum_mismatch';

const maximumMapBytes = 10 * 1024 * 1024;
const defaultReadTimeoutMs = 2_000;
const servicePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const releasePattern = /^[a-f0-9]{40}$/;
const generatedFilePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

function reportUnavailable(reason: string, serviceName: string): void {
  // Fixed code + generic message: never forward object-store paths or map content to telemetry.
  if (isProcessorSelfCapture(serviceName)) return;
  captureOpsException(new Error(`Release source map unavailable: ${reason}`), {
    code: 'SOURCE_MAP_READ_FAILED',
    source: 'job',
    status: 500
  });
}

function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

/**
 * Symbolicates from the private object store only while the live release_metadata flag is on.
 * One deadline signal covers flag lookup, PostgreSQL metadata reads, and file reads.
 */
export function createProcessorSymbolicator(input: {
  readMap: (query: MapQuery, signal: AbortSignal) => Promise<StoredMap | null>;
  isEnabled: (signal: AbortSignal) => Promise<boolean>;
  timeoutMs?: number;
}): {
  symbolicate: (query: { serviceName: string; release: string; stack?: string }) => Promise<{
    status: SymbolicationStatus;
    stackFrames: string[];
  }>;
} {
  const timeoutMs = input.timeoutMs ?? defaultReadTimeoutMs;

  async function safeRead(query: MapQuery, signal: AbortSignal): Promise<StoredMap | null> {
    if (
      !servicePattern.test(query.serviceName) ||
      !releasePattern.test(query.release) ||
      !generatedFilePattern.test(query.generatedFile)
    ) {
      return null;
    }
    try {
      const result = await input.readMap(query, signal);
      if (!result) return null;
      if (Buffer.byteLength(result.content, 'utf8') > maximumMapBytes) {
        reportUnavailable('map exceeds size limit', query.serviceName);
        return null;
      }
      try {
        const parsed: unknown = JSON.parse(result.content);
        if ((parsed as { version?: unknown } | null)?.version !== 3) throw new Error('not v3');
      } catch {
        reportUnavailable('map is not a valid version 3 source map', query.serviceName);
        return null;
      }
      return result;
    } catch (error) {
      if (!isAbort(error)) reportUnavailable('read failed', query.serviceName);
      return null;
    }
  }

  const fallback = new SourceMapService({ find: async () => null });
  return {
    async symbolicate(query) {
      const controller = new AbortController();
      let resolveTimeout!: () => void;
      const timeout = new Promise<'timeout'>((resolve) => {
        resolveTimeout = () => resolve('timeout');
      });
      const timer = setTimeout(() => {
        controller.abort();
        resolveTimeout();
      }, timeoutMs);

      const operation = (async () => {
        if (!(await input.isEnabled(controller.signal))) return fallback.symbolicate(query);
        return new SourceMapService({
          find: (mapQuery) => safeRead(mapQuery, controller.signal)
        }).symbolicate(query);
      })();

      try {
        const result = await Promise.race([operation, timeout]);
        if (result === 'timeout') {
          reportUnavailable('read timed out', query.serviceName);
          return fallback.symbolicate(query);
        }
        return result;
      } catch (error) {
        if (!isAbort(error)) reportUnavailable('symbolication failed', query.serviceName);
        return fallback.symbolicate(query);
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
