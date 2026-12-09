import { captureOpsException } from '../../telemetry/runtimeTelemetry.js';

import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { assertPermission, type OpsRole } from '../../../../../packages/security/src/sessions.js';
import { admitWrite, isFreezeError, type WriteAdmission } from '../../runtime/freezeGate.js';
import type { LegacyMonitoringClient } from './legacyMonitoringClient.js';
import {
  realtimeBrowserMetricsQuerySchema,
  type RealtimeBrowserMetricsFilters,
  type RealtimeBrowserMetricsResponse
} from './realtimeBrowserMetrics.js';

type Principal = {
  sessionId: string;
  userId: string;
  role: OpsRole;
  username?: string;
  displayName?: string;
};
type MonitoringClient = Pick<
  LegacyMonitoringClient,
  | 'getOverview'
  | 'getInfrastructureHistory'
  | 'acknowledgeIncident'
  | 'getZaloLink'
  | 'createZaloLinkCode'
  | 'disableZaloLink'
>;

const noteSchema = z.object({ note: z.string().min(1).max(500) }).strict();
const rangeSchema = z.enum(['1h', '24h', '7d', '30d']);

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
}

function errorCode(error: unknown): string {
  return error instanceof Error && error.message === 'LEGACY_MONITORING_UNAVAILABLE'
    ? 'MONITORING_UNAVAILABLE'
    : 'MONITORING_REQUEST_FAILED';
}

function adapterPrincipal(value: Principal): { userId: string; role: OpsRole } {
  return { userId: value.userId, role: value.role };
}

export function createMonitoringRouter(input: {
  /** OM-19b: DB write-freeze admission for ack / Zalo link writes. */
  admission?: WriteAdmission;
  client: MonitoringClient;
  realtimeMetrics: {
    read: (filters: RealtimeBrowserMetricsFilters) => Promise<RealtimeBrowserMetricsResponse>;
  };
  session: {
    authorize: (input: {
      cookieHeader?: string;
      csrfToken?: string;
      mutation: boolean;
    }) => Promise<Principal | null>;
  };
  allowedOrigin?: string;
}): Router {
  const router = express.Router();
  router.use(express.json({ limit: '16kb', strict: true }));
  const allowedOrigin = input.allowedOrigin ?? 'https://man.thienuy.edu.vn';

  async function principal(
    request: Request,
    response: Response,
    mutation: boolean
  ): Promise<Principal | null> {
    noStore(response);
    if (mutation && request.get('origin') !== allowedOrigin) {
      response.status(403).json({ code: 'ORIGIN_DENIED' });
      return null;
    }
    if (mutation && !request.get('X-Ops-CSRF')) {
      response.status(403).json({ code: 'CSRF_REQUIRED' });
      return null;
    }
    const authorizeInput: { mutation: boolean; cookieHeader?: string; csrfToken?: string } = {
      mutation
    };
    const cookieHeader = request.get('cookie');
    const csrfToken = request.get('X-Ops-CSRF');
    if (cookieHeader) authorizeInput.cookieHeader = cookieHeader;
    if (csrfToken) authorizeInput.csrfToken = csrfToken;
    const value = await input.session.authorize(authorizeInput);
    if (!value) {
      response.status(401).json({ code: 'AUTH_DENIED' });
      return null;
    }
    return value;
  }

  async function proxy(
    response: Response,
    operation: () => Promise<unknown>,
    write?: { owner: string }
  ): Promise<void> {
    try {
      response
        .status(200)
        .json(
          write
            ? await admitWrite(input.admission, { kind: 'workflow', owner: write.owner, work: operation })
            : await operation()
        );
    } catch (error) {
      if (isFreezeError(error)) {
        response.status(503).json({ code: error.code });
        return;
      }
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined
      });
      response.status(503).json({ code: errorCode(error) });
    }
  }

  router.get('/monitoring/overview', async (request, response) => {
    const value = await principal(request, response, false);
    if (value) await proxy(response, () => input.client.getOverview(adapterPrincipal(value)));
  });
  router.get('/monitoring/infrastructure/history', async (request, response) => {
    const value = await principal(request, response, false);
    if (!value) return;
    const parsed = rangeSchema.safeParse(request.query.range);
    if (!parsed.success) {
      response.status(400).json({ code: 'INVALID_RANGE' });
      return;
    }
    await proxy(response, () =>
      input.client.getInfrastructureHistory({ ...adapterPrincipal(value), range: parsed.data })
    );
  });
  router.get('/monitoring/realtime-browser', async (request, response) => {
    const value = await principal(request, response, false);
    if (!value) return;
    try {
      assertPermission(value.role, 'health:read');
    } catch {
      response.status(403).json({ code: 'PERMISSION_DENIED' });
      return;
    }
    const parsed = realtimeBrowserMetricsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ code: 'INVALID_REALTIME_BROWSER_QUERY' });
      return;
    }
    await proxy(response, () => input.realtimeMetrics.read(parsed.data));
  });
  router.post('/monitoring/incidents/:id/ack', async (request, response) => {
    const value = await principal(request, response, true);
    if (!value) return;
    const parsed = noteSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ code: 'INVALID_ACK_REQUEST' });
      return;
    }
    await proxy(
      response,
      () =>
        input.client.acknowledgeIncident({
          ...adapterPrincipal(value),
          incidentId: request.params.id ?? '',
          note: parsed.data.note
        }),
      { owner: `legacy:incident-ack:${request.params.id ?? ''}` }
    );
  });
  router.get('/zalo/link', async (request, response) => {
    const value = await principal(request, response, false);
    if (value) await proxy(response, () => input.client.getZaloLink(adapterPrincipal(value)));
  });
  router.post('/zalo/link-code', async (request, response) => {
    const value = await principal(request, response, true);
    if (!value) return;
    try {
      response.status(201).json(
        await admitWrite(input.admission, {
          kind: 'workflow',
          owner: 'legacy:zalo-link-code',
          work: () => input.client.createZaloLinkCode(adapterPrincipal(value))
        })
      );
    } catch (error) {
      if (isFreezeError(error)) {
        response.status(503).json({ code: error.code });
        return;
      }
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method
      });
      response.status(503).json({ code: errorCode(error) });
    }
  });
  router.delete('/zalo/link', async (request, response) => {
    const value = await principal(request, response, true);
    if (!value) return;
    try {
      await admitWrite(input.admission, {
        kind: 'workflow',
        owner: 'legacy:zalo-unlink',
        work: () => input.client.disableZaloLink(adapterPrincipal(value))
      });
      response.status(204).end();
    } catch (error) {
      if (isFreezeError(error)) {
        response.status(503).json({ code: error.code });
        return;
      }
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method
      });
      response.status(503).json({ code: errorCode(error) });
    }
  });
  return router;
}
