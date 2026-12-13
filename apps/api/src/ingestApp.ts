// Ingest-only Express app for the dedicated listener (default 127.0.0.1:3102, ops-merge c10 §D).
// It exposes nothing but /healthz, /api/v1/ingest/*, /api/v1/releases and (P2) /internal/v1/logs/*;
// it must never grow auth, issue, SQL, database or account routes.
import express, { type ErrorRequestHandler, type Router } from 'express';

import { createIngestRouter } from './modules/ingest/ingestRoutes.js';
import { createReleaseRouter } from './modules/releases/releaseRoutes.js';
import type { createOpsApi } from './index.js';
import { captureOpsException } from './telemetry/runtimeTelemetry.js';
import { OpsAdmissionError } from '../../../packages/db/src/opsSchemaAdmission.js';
import {
  resolveIngestIngress,
  type IngestIngressResolver,
  type IngestProvenanceDependencies
} from './modules/ingest/ingestProvenance.js';

type IngestTelemetry = NonNullable<Parameters<typeof createOpsApi>[0]['telemetry']>;

export function createIngestOnlyApi(input: {
  ingest: Parameters<typeof createIngestRouter>[0];
  releases?: Parameters<typeof createReleaseRouter>[0];
  ingress?: IngestIngressResolver;
  ingestProvenance?: IngestProvenanceDependencies;
  /** Router owned by P2 (OM-21b); mounted at /internal/v1/logs so it serves POST /internal/v1/logs/batch. */
  logsBatch?: Router;
  /** Same semantics as the legacy app (createOpsApi): loopback nginx forwards the real client IP. */
  trustedProxy?: string | readonly string[];
  /** Same contract as the legacy app: unhealthy telemetry degrades /healthz, errors are captured. */
  telemetry?: IngestTelemetry;
}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // No proxy header is trusted unless the runtime opts in (loopback nginx), as the legacy app does.
  app.set(
    'trust proxy',
    input.trustedProxy
      ? typeof input.trustedProxy === 'string'
        ? input.trustedProxy
        : [...input.trustedProxy]
      : false
  );
  app.get('/healthz', (_request, response) => {
    if (input.telemetry && !input.telemetry.healthy()) {
      response.status(503).json({ status: 'degraded', reason: 'telemetry_unavailable' });
      return;
    }
    response.status(200).json({ status: 'ok' });
  });
  app.use(
    '/api/v1/ingest',
    createIngestRouter({
      ...input.ingest,
      ingress: input.ingress ?? resolveIngestIngress,
      ...(input.ingestProvenance ? { provenance: input.ingestProvenance } : {})
    })
  );
  if (input.releases) {
    app.use(
      '/api/v1/releases',
      createReleaseRouter({
        ...input.releases,
        ingress: input.ingress ?? resolveIngestIngress,
        ...(input.ingestProvenance ? { provenance: input.ingestProvenance } : {})
      })
    );
  }
  if (input.logsBatch) app.use('/internal/v1/logs', input.logsBatch);
  const errorHandler: ErrorRequestHandler = (error, request, response, next) => {
    const admissionClosed =
      error instanceof OpsAdmissionError && error.code === 'OPS_ADMISSION_CLOSED';
    try {
      input.telemetry?.captureException(error, {
        code: 'API_UNHANDLED_EXCEPTION',
        source: 'api',
        route: request.path,
        method: request.method,
        status: 500
      });
    } catch (telemetryError) {
      captureOpsException(error, {
        code: 'API_UNHANDLED_EXCEPTION',
        source: 'api',
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method,
        status: 500,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined
      });
      captureOpsException(telemetryError, {
        code: 'TELEMETRY_REPORTER_FAILED',
        source: 'process',
        status: 500
      });
      // Capturing must not interfere with the originating response.
    }
    if (response.headersSent) {
      next(error);
      return;
    }
    if (admissionClosed) {
      response.setHeader('Retry-After', '1');
      response.status(503).json({ accepted: false, code: 'OPS_ADMISSION_CLOSED' });
      return;
    }
    response.status(500).json({ accepted: false, code: 'INTERNAL_ERROR' });
  };
  app.use(errorHandler);
  return app;
}
