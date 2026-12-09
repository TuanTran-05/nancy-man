// Ingest-only Express app for the dedicated listener (default 127.0.0.1:3102, ops-merge c10 §D).
// It exposes nothing but /healthz, /api/v1/ingest/*, /api/v1/releases and (P2) /internal/v1/logs/*;
// it must never grow auth, issue, SQL, database or account routes.
import express, { type Router } from 'express';

import { createIngestRouter } from './modules/ingest/ingestRoutes.js';
import { createReleaseRouter } from './modules/releases/releaseRoutes.js';

export function createIngestOnlyApi(input: {
  ingest: Parameters<typeof createIngestRouter>[0];
  releases?: Parameters<typeof createReleaseRouter>[0];
  /** Router owned by P2 (OM-21b); mounted at /internal/v1/logs so it serves POST /internal/v1/logs/batch. */
  logsBatch?: Router;
}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // Only loopback peers (nginx on the same host); no proxy header is trusted on this listener.
  app.set('trust proxy', false);
  app.get('/healthz', (_request, response) => {
    response.status(200).json({ status: 'ok' });
  });
  app.use('/api/v1/ingest', createIngestRouter(input.ingest));
  if (input.releases) app.use('/api/v1/releases', createReleaseRouter(input.releases));
  if (input.logsBatch) app.use('/internal/v1/logs', input.logsBatch);
  return app;
}
