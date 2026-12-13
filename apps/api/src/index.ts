import { captureOpsException } from './telemetry/runtimeTelemetry.js';

import express, { type ErrorRequestHandler } from 'express';

import { createIngestRouter } from './modules/ingest/ingestRoutes.js';
import { createIssueRouter } from './modules/issues/issueRoutes.js';
import { createAuthRouter } from './modules/auth/authRoutes.js';
import { createReleaseRouter } from './modules/releases/releaseRoutes.js';
import { createSqlRouter } from './modules/sql/sqlRoutes.js';
import { createDatabaseRouter } from './modules/database/databaseRoutes.js';
import { createIncidentRouter } from './modules/incidents/incidentRoutes.js';
import { createAccountRouter } from './modules/accounts/accountRoutes.js';
import { createMonitoringRouter } from './modules/monitoring/monitoringRoutes.js';
import { createVariablesRouter } from './modules/variables/variablesRoutes.js';
import { createConfigChangeRouter } from './modules/variables/configChangeRoutes.js';
import { OpsAdmissionError } from '../../../packages/db/src/opsSchemaAdmission.js';
import {
  resolveIngestIngress,
  type IngestIngressResolver,
  type IngestProvenanceDependencies
} from './modules/ingest/ingestProvenance.js';

export function createOpsApi(input: {
  ingest: Parameters<typeof createIngestRouter>[0];
  ingress?: IngestIngressResolver;
  ingestProvenance?: IngestProvenanceDependencies;
  releases?: Parameters<typeof createReleaseRouter>[0];
  auth?: Parameters<typeof createAuthRouter>[0];
  issues?: Parameters<typeof createIssueRouter>[0];
  incidents?: Parameters<typeof createIncidentRouter>[0];
  database?: Parameters<typeof createDatabaseRouter>[0];
  sql?: Parameters<typeof createSqlRouter>[0];
  accounts?: Parameters<typeof createAccountRouter>[0];
  monitoring?: Parameters<typeof createMonitoringRouter>[0];
  variables?: Parameters<typeof createVariablesRouter>[0];
  configChanges?: Parameters<typeof createConfigChangeRouter>[0];
  trustedProxy?: string | readonly string[];
  telemetry?: {
    captureException: (
      error: unknown,
      context: {
        code: string;
        source: 'api';
        route: string;
        method: string;
        status: 500;
      }
    ) => unknown;
    healthy: () => boolean;
  };
}) {
  const app = express();
  app.disable('x-powered-by');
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
  if (input.database) {
    app.use('/api/v1/database', (_request, response, next) => {
      response.setHeader('Cache-Control', 'no-store');
      next();
    });
    app.use('/api/v1/database', express.json({ limit: '64kb', strict: true }));
  }
  app.use(
    '/api/v1/ingest',
    createIngestRouter({
      ...input.ingest,
      ingress: input.ingress ?? resolveIngestIngress,
      ...(input.ingestProvenance ? { provenance: input.ingestProvenance } : {})
    })
  );
  if (input.auth) app.use('/api/v1/auth', createAuthRouter(input.auth));
  if (input.accounts) app.use('/api/v1/users', createAccountRouter(input.accounts));
  if (input.monitoring) app.use('/api/v1', createMonitoringRouter(input.monitoring));
  if (input.variables) app.use('/api/v1', createVariablesRouter(input.variables));
  if (input.configChanges) app.use('/api/v1', createConfigChangeRouter(input.configChanges));
  if (input.issues) app.use('/api/v1/issues', createIssueRouter(input.issues));
  if (input.incidents) app.use('/api/v1/incidents', createIncidentRouter(input.incidents));
  if (input.database) app.use('/api/v1/database', createDatabaseRouter(input.database));
  if (input.sql) app.use('/api/v1/sql', createSqlRouter(input.sql));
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

  const errorHandler: ErrorRequestHandler = (error, request, response, next) => {
    const admissionClosed =
      error instanceof OpsAdmissionError && error.code === 'OPS_ADMISSION_CLOSED';
    const databaseExplorerPath =
      request.path === '/api/v1/database/targets' ||
      request.path === '/api/v1/database/pii-reveal' ||
      /^\/api\/v1\/database\/[^/]+\/schema$/u.test(request.path) ||
      /^\/api\/v1\/database\/[^/]+\/rows\/query$/u.test(request.path) ||
      /^\/api\/v1\/database\/[^/]+\/relations\/query$/u.test(request.path);
    if (databaseExplorerPath && error && typeof error === 'object' && 'type' in error) {
      const parserError = error as { type?: unknown };
      if (parserError.type === 'entity.parse.failed') {
        response.status(400).json({ code: 'INVALID_JSON' });
        return;
      }
      if (parserError.type === 'entity.too.large') {
        response.status(413).json({ code: 'REQUEST_TOO_LARGE' });
        return;
      }
    }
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
