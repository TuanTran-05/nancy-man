import { join } from 'node:path';

import {
  createConfiguredRuntimeTelemetry,
  type RuntimeTelemetry
} from '../../../../packages/telemetry-sdk/src/runtimeTelemetry.js';
import type { TelemetrySource } from '../../../../packages/contracts/src/telemetry.js';
export {
  captureOpsException,
  flushOpsRuntimeTelemetry,
  flushRuntimeTelemetryFailOpen,
  installOpsRuntimeTelemetry
} from '../../../../packages/telemetry-sdk/src/runtimeCaptureFacade.js';

type ConfiguredTelemetryInput = Parameters<typeof createConfiguredRuntimeTelemetry>[0];
export const processorServiceName = 'edutrack-ops-processor';

export function isProcessorSelfCapture(serviceName: string, source: TelemetrySource): boolean {
  // Browser ingest only persists source='browser'; browser payloads cannot claim server provenance.
  return serviceName === processorServiceName && source !== 'browser';
}

export function createProcessorRuntimeTelemetry(
  input: Omit<ConfiguredTelemetryInput, 'service' | 'spoolDirectory'>
): RuntimeTelemetry {
  return createConfiguredRuntimeTelemetry({
    ...input,
    service: processorServiceName,
    spoolDirectory: join(input.config.spoolDirectory, 'processor')
  });
}
