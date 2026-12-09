import { captureOpsException } from '../../telemetry/runtimeTelemetry.js';

import express, { type Router } from 'express';
import { z } from 'zod';

import { assertPermission, type OpsRole } from '../../../../../packages/security/src/sessions.js';
import { admitWrite, isFreezeError, type WriteAdmission } from '../../runtime/freezeGate.js';

type IncidentSeverity = 'critical' | 'high' | 'medium' | 'low';

export function createIncidentRouter(input: {
  /** OM-19b: DB write-freeze admission for every mutation. */
  admission?: WriteAdmission;
  authorize: (input: {
    cookieHeader?: string;
    csrfToken?: string;
    mutation: boolean;
  }) => Promise<{ role: OpsRole; userId: string } | null>;
  incidents: {
    list: (input: { limit: number }) => Promise<unknown[]>;
    create: (input: {
      actorUserId: string;
      title: string;
      severity: IncidentSeverity;
      summary?: string;
      issueIds: string[];
    }) => Promise<{ id: string; incidentKey: string; linkedIssueCount: number } | null>;
    linkIssue?: (input: {
      incidentId: string;
      issueId: string;
      actorUserId: string;
    }) => Promise<boolean>;
  };
}): Router {
  const router = express.Router();

  router.get('/', async (request, response, next) => {
    try {
      const cookieHeader = request.get('cookie');
      const principal = await input.authorize({
        ...(cookieHeader ? { cookieHeader } : {}),
        mutation: false
      });
      if (!principal) return response.status(401).json({ code: 'AUTH_DENIED' });
      try {
        assertPermission(principal.role, 'issues:read');
      } catch (error) {
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'api',
          status: 500,
          requestId: () =>
            typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
          route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
          method: () => request.method
        });
        return response.status(403).json({ code: 'PERMISSION_DENIED' });
      }
      const rawLimit = Number(request.query.limit ?? '50');
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      return response.status(200).json({ incidents: await input.incidents.list({ limit }) });
    } catch (error) {
      if (isFreezeError(error)) return response.status(503).json({ code: error.code });
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        deferUntilHandled: true,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method
      });
      next(error);
    }
  });

  router.post('/', express.json({ limit: '12kb' }), async (request, response, next) => {
    try {
      const parsed = z
        .object({
          title: z.string().trim().min(3).max(200),
          severity: z.enum(['critical', 'high', 'medium', 'low']),
          summary: z.string().trim().min(1).max(4_000).optional(),
          issueIds: z.array(z.string().uuid()).max(50).default([])
        })
        .safeParse(request.body);
      if (!parsed.success) return response.status(400).json({ code: 'INVALID_INCIDENT' });
      const cookieHeader = request.get('cookie');
      const csrfToken = request.get('X-Ops-CSRF');
      const principal = await input.authorize({
        ...(cookieHeader ? { cookieHeader } : {}),
        ...(csrfToken ? { csrfToken } : {}),
        mutation: true
      });
      if (!principal) return response.status(401).json({ code: 'AUTH_DENIED' });
      try {
        assertPermission(principal.role, 'issues:write');
      } catch (error) {
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'api',
          status: 500,
          requestId: () =>
            typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
          route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
          method: () => request.method
        });
        return response.status(403).json({ code: 'PERMISSION_DENIED' });
      }
      const incident = await admitWrite(input.admission, {
        kind: 'workflow',
        owner: 'legacy:incident-create',
        work: () =>
          input.incidents.create({
            actorUserId: principal.userId,
            title: parsed.data.title,
            severity: parsed.data.severity,
            issueIds: parsed.data.issueIds,
            ...(parsed.data.summary ? { summary: parsed.data.summary } : {})
          })
      });
      return incident
        ? response.status(201).json({
            incidentId: incident.id,
            incidentKey: incident.incidentKey,
            linkedIssueCount: incident.linkedIssueCount
          })
        : response.status(400).json({ code: 'INCIDENT_ISSUE_LINK_INVALID' });
    } catch (error) {
      if (isFreezeError(error)) return response.status(503).json({ code: error.code });
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        deferUntilHandled: true,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method
      });
      next(error);
    }
  });

  router.post(
    '/:incidentId/issues',
    express.json({ limit: '2kb' }),
    async (request, response, next) => {
      try {
        const parsed = z.object({ issueId: z.string().uuid() }).safeParse(request.body);
        const incidentId = z.string().uuid().safeParse(request.params.incidentId);
        if (!parsed.success || !incidentId.success)
          return response.status(400).json({ code: 'INVALID_INCIDENT_ISSUE_LINK' });
        const cookieHeader = request.get('cookie');
        const csrfToken = request.get('X-Ops-CSRF');
        const principal = await input.authorize({
          ...(cookieHeader ? { cookieHeader } : {}),
          ...(csrfToken ? { csrfToken } : {}),
          mutation: true
        });
        if (!principal) return response.status(401).json({ code: 'AUTH_DENIED' });
        try {
          assertPermission(principal.role, 'issues:write');
        } catch (error) {
          captureOpsException(error, {
            code: 'UNHANDLED_OPS_EXCEPTION',
            source: 'api',
            status: 500,
            requestId: () =>
              typeof response.locals?.requestId === 'string'
                ? response.locals.requestId
                : undefined,
            route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
            method: () => request.method
          });
          return response.status(403).json({ code: 'PERMISSION_DENIED' });
        }
        if (!input.incidents.linkIssue)
          return response.status(404).json({ code: 'INCIDENT_LINK_UNAVAILABLE' });
        const linkIssue = input.incidents.linkIssue;
        const linked = await admitWrite(input.admission, {
          kind: 'workflow',
          owner: `legacy:incident-link:${incidentId.data}`,
          work: () =>
            linkIssue({
              incidentId: incidentId.data,
              issueId: parsed.data.issueId,
              actorUserId: principal.userId
            })
        });
        return linked
          ? response.status(204).end()
          : response.status(404).json({ code: 'INCIDENT_OR_ISSUE_NOT_FOUND' });
      } catch (error) {
        if (isFreezeError(error)) return response.status(503).json({ code: error.code });
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'api',
          status: 500,
          deferUntilHandled: true,
          requestId: () =>
            typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
          route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
          method: () => request.method
        });
        next(error);
      }
    }
  );

  return router;
}
