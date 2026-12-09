// Express app for the Platform broker listener (default 127.0.0.1:3103, ops-merge c10 §D).
// Only /broker/v1/*; there is no /api/v1, no /healthz and no session cookie auth on this listener.
// Every request must carry a valid Platform assertion; routes are registered by OM-12d (BROKER_ROUTES).
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';

import type { BrokerDependencies } from './brokerDependencies.js';

export type { BrokerDependencies } from './brokerDependencies.js';

export const BROKER_DEFAULT_MAX_BODY_BYTES = 65_536;

function fail(response: Response, status: number, code: string): void {
  response.status(status).json({ code });
}

export function createBrokerApi(input: BrokerDependencies): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use('/broker/v1', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  // The signature covers the exact body bytes, so the body stays a raw Buffer for every content type.
  app.use(
    '/broker/v1',
    express.raw({ type: () => true, limit: BROKER_DEFAULT_MAX_BODY_BYTES })
  );
  app.use('/broker/v1', async (request: Request, response: Response, next) => {
    try {
      const method = request.method.toUpperCase();
      const result = await input.authorize(request, {
        mutation: method !== 'GET' && method !== 'HEAD',
        maxBodyBytes: BROKER_DEFAULT_MAX_BODY_BYTES
      });
      if (!result.ok) {
        fail(response, result.status, result.code);
        return;
      }
      next();
    } catch {
      // An authorizer defect must never look like success or like an authentication verdict.
      fail(response, 503, 'SESSION_CHECK_UNAVAILABLE');
    }
  });
  // OM-12d registers the real routes (BROKER_ROUTES) before this fallback.
  app.use('/broker/v1', (_request, response) => {
    fail(response, 404, 'NOT_FOUND');
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const type = error && typeof error === 'object' && 'type' in error ? (error as { type?: unknown }).type : undefined;
    if (type === 'entity.too.large') {
      fail(response, 413, 'REQUEST_TOO_LARGE');
      return;
    }
    fail(response, 400, 'INVALID_REQUEST');
  };
  app.use(errorHandler);
  return app;
}
