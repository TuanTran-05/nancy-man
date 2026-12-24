import { readFileSync } from 'node:fs';

import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

// An unreadable credential must not stop the collector: the probe then reports
// `app_identity_missing`. A read error carries the path only, never file content.
export function readHealthToken(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim() || undefined;
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'job',
      status: 500
    });
    return undefined;
  }
}
