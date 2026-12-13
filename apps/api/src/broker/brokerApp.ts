// Express app for the Platform broker listener (default 127.0.0.1:3103, ops-merge c10 §D).
// The only cookie-authenticated exception is the exact direct TOTP route set under /ops-auth/v1.
// Every /broker/v1/* request carries a Platform assertion, with routes from BROKER_ROUTES (OM-12d) and each one
// authorized with its own mutation flag and body limit. There is no /api/v1 or /healthz on this listener.
import { randomUUID } from 'node:crypto';

import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response
} from 'express';

import { captureOpsException } from '../telemetry/runtimeTelemetry.js';
import type { BrokerDependencies } from './brokerDependencies.js';
import { createFlagsRoutes } from './routes/flagsRoutes.js';
import { createIssuesRoutes } from './routes/issuesRoutes.js';
import { createOverviewRoutes } from './routes/overviewRoutes.js';
import { createZaloRoutes } from './routes/zaloRoutes.js';
import { createOpsLogQueryRouter } from '../modules/logs/logQueryRoutes.js';
import { createExportOpsCsv, createOpsCsvExportRouter } from '../modules/logs/logExportRoutes.js';
import { createPlatformTotpRouter } from '../modules/auth/platformTotpRoutes.js';
import { createPrivilegedAuditRoutes } from '../modules/audit/privilegedAuditRoutes.js';
import {
  createPlatformDatabaseDisabledRoutes,
  createPlatformDatabaseRoutes
} from '../modules/database/platformDatabaseRoutes.js';
import { createPlatformVariableRoutes } from '../modules/variables/platformVariableRoutes.js';
import { sendError, type BrokerHandlerMap } from './routes/context.js';
import {
  BROKER_DEFAULT_MAX_BODY_BYTES,
  matchBrokerRoute,
  type BrokerRouteMatch
} from './routeTable.js';

export type { BrokerDependencies } from './brokerDependencies.js';
export { BROKER_DEFAULT_MAX_BODY_BYTES } from './routeTable.js';

type Locals = { requestId: string; match: BrokerRouteMatch };

function locals(response: Response): Locals {
  return response.locals as Locals;
}

export function createBrokerApi(input: BrokerDependencies): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  const handlers: BrokerHandlerMap = {
    ...createPlatformVariableRoutes(input),
    ...createFlagsRoutes(input),
    ...createOverviewRoutes(input),
    ...createIssuesRoutes(input),
    ...createPrivilegedAuditRoutes(input),
    ...createZaloRoutes(input)
  };
  if (input.platformDatabase) {
    Object.assign(handlers, createPlatformDatabaseRoutes({
      ...input.platformDatabase,
      flags: input.flags,
      identities: input.identities,
      ...(input.admission ? { admission: input.admission } : {})
    }));
  } else {
    Object.assign(handlers, createPlatformDatabaseDisabledRoutes(input));
  }
  if (input.platformTotp) {
    app.use('/ops-auth/v1', createPlatformTotpRouter(input.platformTotp));
  }
  if (input.logQueries && input.recheckSession) {
    if (input.exportAudit) {
      const exporters = createOpsCsvExportRouter({
        authorize: input.authorize,
        recheckSession: input.recheckSession,
        flags: input.flags,
        exportCsv: createExportOpsCsv({
          flags: input.flags,
          queryIndexed: input.logQueries.queryIndexed,
          listIssues: (value) => input.issues.list(value),
          audit: input.exportAudit
        })
      });
      app.use('/broker/v1/logs', exporters.logs);
      app.use('/broker/v1/issues', exporters.issues);
    }
    app.use(
      '/broker/v1/logs',
      createOpsLogQueryRouter({
        authorize: input.authorize,
        recheckSession: input.recheckSession,
        flags: input.flags,
        ...input.logQueries
      })
    );
  }
  const rawParsers = new Map<number, RequestHandler>();
  const rawParser = (limit: number): RequestHandler => {
    let parser = rawParsers.get(limit);
    if (!parser) {
      // The signature covers the exact body bytes, so the body stays a raw Buffer for every content type.
      parser = express.raw({ type: () => true, limit });
      rawParsers.set(limit, parser);
    }
    return parser;
  };

  app.use('/broker/v1', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    const state = locals(response);
    state.requestId = randomUUID();
    state.match = matchBrokerRoute(request.method, request.path.replace(/^\//u, ''));
    next();
  });
  app.use('/broker/v1', (request, response, next) => {
    const { match } = locals(response);
    rawParser(match.kind === 'match' ? match.entry.maxBodyBytes : BROKER_DEFAULT_MAX_BODY_BYTES)(
      request,
      response,
      next
    );
  });
  app.use('/broker/v1', async (request: Request, response: Response, next) => {
    const { match, requestId } = locals(response);
    const method = request.method.toUpperCase();
    let result: Awaited<ReturnType<BrokerDependencies['authorize']>>;
    try {
      result = await input.authorize(request, {
        mutation:
          match.kind === 'match' ? match.entry.mutation : method !== 'GET' && method !== 'HEAD',
        fresh: match.kind === 'match' && match.entry.fresh === true,
        maxBodyBytes:
          match.kind === 'match' ? match.entry.maxBodyBytes : BROKER_DEFAULT_MAX_BODY_BYTES
      });
    } catch {
      // An authorizer defect must never look like success or like an authentication verdict.
      sendError(response, requestId, 503, 'SESSION_CHECK_UNAVAILABLE', 'SESSION_CHECK_UNAVAILABLE');
      return;
    }
    if (!result.ok) {
      sendError(response, requestId, result.status, result.code, result.code);
      return;
    }
    if (match.kind === 'method-not-allowed') {
      response.setHeader('Allow', match.allow.join(', '));
      sendError(response, requestId, 405, 'METHOD_NOT_ALLOWED');
      return;
    }
    const handler =
      match.kind === 'match' ? handlers[`${match.entry.method} ${match.entry.suffix}`] : undefined;
    if (match.kind !== 'match' || !handler) {
      sendError(response, requestId, 404, 'NOT_FOUND');
      return;
    }
    try {
      await handler(
        {
          principal: result.principal,
          gate: result.gate,
          requestId,
          entry: match.entry,
          params: match.params
        },
        request,
        response
      );
    } catch (error) {
      if (response.headersSent) {
        next(error);
        return;
      }
      captureOpsException(error, { code: 'UNHANDLED_OPS_EXCEPTION', source: 'api', status: 500 });
      sendError(response, requestId, 500, 'INTERNAL_ERROR');
    }
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const requestId = locals(response).requestId ?? randomUUID();
    const type =
      error && typeof error === 'object' && 'type' in error
        ? (error as { type?: unknown }).type
        : undefined;
    if (type === 'entity.too.large') {
      sendError(response, requestId, 413, 'REQUEST_TOO_LARGE');
      return;
    }
    sendError(response, requestId, 400, 'INVALID_REQUEST');
  };
  app.use(errorHandler);
  return app;
}
