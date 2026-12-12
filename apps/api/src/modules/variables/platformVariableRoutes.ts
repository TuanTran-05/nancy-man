import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  ChangeSaveRequestSchema,
  ChangeValidateRequestSchema
} from '../../../../../packages/config-contracts/src/changeProtocol.js';
import type { BrokerDependencies } from '../../broker/brokerDependencies.js';
import { sendError, requireFlags, runWrite, type BrokerContext, type BrokerHandlerMap } from '../../broker/routes/context.js';
import { toStaffOpsContext } from '../auth/platformGrantService.js';
import { admitWrite, isFreezeError } from '../../runtime/freezeGate.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const EVENT_ID_RE = /^(?:EVT_[A-Za-z0-9_]+|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;
const changeIdPattern = UUID_RE;

const createChangeSchema = z.object({
  appId: z.string().regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u),
  reason: z.string().trim().min(3).max(2_000),
  supersedesChangeId: z.string().regex(UUID_RE).optional()
}).strict();
const emptyBodySchema = z.object({}).strict();

type RouteDeps = Pick<BrokerDependencies, 'flags' | 'admission' | 'identities' | 'platformVariables' | 'recheckSession'>;

function staffContext(context: BrokerContext) {
  return toStaffOpsContext({
    principal: context.principal,
    gate: context.gate,
    requestId: context.requestId
  });
}
function parseBody(request: Request): unknown | null {
  if (!Buffer.isBuffer(request.body)) return null;
  try {
    return JSON.parse(request.body.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function grantHeader(request: Request): string | null {
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === 'x-ops-grant-id') {
      values.push(request.rawHeaders[index + 1] ?? '');
    }
  }
  if (values.length > 1) return null;
  const value = values[0] ?? request.get('x-ops-grant-id');
  return typeof value === 'string' && UUID_RE.test(value) ? value : null;
}

function errorStatus(error: unknown): number {
  if (error && typeof error === 'object' && 'status' in error &&
      (error.status === 401 || error.status === 403 || error.status === 503)) {
    return error.status;
  }
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : '';
  if (code === 'GRANT_REQUIRED' || code === 'GRANT_EXPIRED' || code === 'GRANT_NOT_REUSABLE') return 403;
  if (code === 'NOT_FOUND' || code === 'CONFIG_CHANGE_NOT_FOUND') return 404;
  if (code === 'INVALID_REQUEST') return 400;
  if (code === 'CONFIG_CHANGE_INVALID_STATE' || code === 'CONFIG_SOURCE_CHANGED') return 409;
  if (code === 'CONFIG_APPLICATION_BLOCKED') return 423;
  return 503;
}

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'VARIABLES_UNAVAILABLE';
}

function bodyRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function fail(response: Response, context: BrokerContext, error: unknown): void {
  sendError(response, context.requestId, errorStatus(error), errorCode(error));
}

function operationsAvailable(
  service: NonNullable<BrokerDependencies['platformVariables']>,
  context: BrokerContext,
  response: Response
): boolean {
  if (service.operationsReady !== false) return true;
  sendError(response, context.requestId, 503, 'PLATFORM_VARIABLE_SERVICE_UNAVAILABLE');
  return false;
}

async function flags(
  deps: RouteDeps,
  context: BrokerContext,
  response: Response,
  names: readonly string[]
): Promise<boolean> {
  return requireFlags(deps, context, response, names);
}

async function safeWrite<T>(
  deps: RouteDeps,
  context: BrokerContext,
  response: Response,
  work: () => Promise<T>
): Promise<{ value: T } | undefined> {
  try {
    return await runWrite(deps, context, response, work);
  } catch (error) {
    fail(response, context, error);
    return undefined;
  }
}

function sseEvent(event: {
  eventId: string;
  sequence: number;
  state: string;
  reasonCode: string;
  occurredAt: string;
}): string {
  const safe = {
    eventId: event.eventId,
    sequence: event.sequence,
    state: event.state,
    reasonCode: event.reasonCode,
    occurredAt: event.occurredAt
  };
  return `id: ${event.eventId}\nevent: config-change\ndata: ${JSON.stringify(safe)}\n\n`;
}

const terminalStates = new Set([
  'COMPLETED', 'ROLLED_BACK', 'ROLLBACK_FAILED', 'CANCELLED', 'EXPIRED', 'INVALID'
]);

/** Broker handlers for Platform-facing variable inventory and config-change routes (OM-33). */
export function createPlatformVariableRoutes(deps: RouteDeps): BrokerHandlerMap {
  const service = deps.platformVariables;
  if (!service) return {};

  return {
    'GET variables/catalog': async (context, _request, response) => {
      if (!(await flags(deps, context, response, ['console_read']))) return;
      try {
        response.status(200).json(await service.getCatalog(staffContext(context)));
      } catch (error) {
        fail(response, context, error);
      }
    },
    'GET variables': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'reveal_variables']))) return;
      const grantId = grantHeader(request);
      if (!grantId) return sendError(response, context.requestId, 403, 'GRANT_REQUIRED');
      if (!operationsAvailable(service, context, response)) return;
      const controller = new AbortController();
      const abort = () => { if (!response.writableEnded) controller.abort(); };
      response.once('close', abort);
      const result = await safeWrite(deps, context, response, () =>
        service.getVariableInventory({ ctx: staffContext(context), grantId, signal: controller.signal })
      ).finally(() => response.off('close', abort));
      if (result) response.status(200).json(result.value);
    },
    'POST config-changes': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'workflow_write']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const parsed = createChangeSchema.safeParse(parseBody(request));
      if (!parsed.success) return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      const result = await safeWrite(deps, context, response, () =>
        service.createConfigChange({ ctx: staffContext(context), body: parsed.data })
      );
      if (result) response.status(201).json(result.value);
    },
    'PUT config-changes/:changeId/items': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'workflow_write']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const changeId = context.params[0];
      const raw = bodyRecord(parseBody(request));
      const parsed = raw
        ? ChangeValidateRequestSchema.safeParse({ ...raw, changeId, replaceDraft: true })
        : null;
      if (!changeId || !parsed?.success) return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      const result = await safeWrite(deps, context, response, () =>
        service.updateConfigChangeItems({ ctx: staffContext(context), changeId, body: parsed.data })
      );
      if (result) response.status(200).json(result.value);
    },
    'POST config-changes/:changeId/validate': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'workflow_write']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const changeId = context.params[0];
      const raw = bodyRecord(parseBody(request));
      const parsed = raw ? ChangeValidateRequestSchema.safeParse({ ...raw, changeId }) : null;
      if (!changeId || !parsed?.success) return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      const result = await safeWrite(deps, context, response, () =>
        service.validateConfigChange({ ctx: staffContext(context), changeId, body: parsed.data })
      );
      if (result) response.status(200).json(result.value);
    },
    'POST config-changes/:changeId/save': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'workflow_write']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const changeId = context.params[0];
      const raw = bodyRecord(parseBody(request));
      const parsed = raw ? ChangeSaveRequestSchema.safeParse({ ...raw, changeId }) : null;
      if (!changeId || !parsed?.success) return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      const result = await safeWrite(deps, context, response, () =>
        service.saveConfigChange({ ctx: staffContext(context), changeId, body: parsed.data })
      );
      if (result) response.status(200).json(result.value);
    },
    'POST config-changes/:changeId/apply': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'workflow_write', 'reveal_variables', 'config_apply']))) return;
      const changeId = context.params[0];
      if (!changeId || !changeIdPattern.test(changeId) || !emptyBodySchema.safeParse(parseBody(request)).success) {
        return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      }
      if (!operationsAvailable(service, context, response)) return;
      try {
        const ctx = staffContext(context);
        const existing = await service.findPlatformConfigApply?.({ ctx, changeId });
        if (existing) {
          response.status(202).json(existing);
          return;
        }
        const grantId = grantHeader(request);
        if (!grantId) return sendError(response, context.requestId, 403, 'GRANT_REQUIRED');
        const started = await admitWrite(deps.admission, {
          kind: 'config_apply',
          owner: `platform:config-apply:${changeId}`,
          holdUntil: 'reconciled',
          work: async (reservationId) => service.applyPlatformConfigChange({
            ctx,
            changeId,
            grantId,
            reservationId,
            recheckSession: async () => deps.recheckSession
              ? deps.recheckSession(context.principal)
              : { ok: false, status: 503, code: 'SESSION_CHECK_UNAVAILABLE' }
          })
        });
        response.status(202).json(started);
      } catch (error) {
        if (isFreezeError(error)) return sendError(response, context.requestId, 503, error.code);
        fail(response, context, error);
      }
    },
    'GET config-changes/:changeId': async (context, _request, response) => {
      if (!(await flags(deps, context, response, ['console_read']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const changeId = context.params[0];
      if (!changeId) return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      try {
        response.status(200).json(await service.getConfigChange({ ctx: staffContext(context), changeId }));
      } catch (error) {
        fail(response, context, error);
      }
    },
    'GET config-changes/:changeId/events': async (context, request, response) => {
      if (!(await flags(deps, context, response, ['console_read']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const changeId = context.params[0];
      const afterEventId = request.get('Last-Event-ID') ?? undefined;
      if (!changeId || (afterEventId && !EVENT_ID_RE.test(afterEventId)) || !deps.recheckSession) {
        return sendError(response, context.requestId, deps.recheckSession ? 400 : 503, 'STREAM_UNAVAILABLE');
      }
      const initialCheck = await deps.recheckSession(context.principal);
      if (!initialCheck.ok) return sendError(response, context.requestId, initialCheck.status, initialCheck.code);
      let sessionDeadline = Math.min(
        context.principal.deadline.getTime(),
        initialCheck.principal.deadline.getTime()
      );
      if (sessionDeadline <= Date.now()) return sendError(response, context.requestId, 401, 'SESSION_INACTIVE');
      response
        .status(200)
        .setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        .setHeader('Connection', 'keep-alive')
        .setHeader('Cache-Control', 'no-store, private')
        .setHeader('X-Accel-Buffering', 'no');
      const startedAt = Date.now();
      const streamDeadline = Math.min(startedAt + 60_000, sessionDeadline);
      let lastCheck = Date.now();
      let lastSequence = -1;
      let cursor = afterEventId;
      let closed = false;
      const onClose = () => { closed = true; };
      request.once('close', onClose);
      try {
        while (!closed && !response.writableEnded && Date.now() < streamDeadline && Date.now() < sessionDeadline) {
          if (Date.now() - lastCheck >= 10_000) {
            const check = await deps.recheckSession(context.principal);
            if (!check.ok || check.principal.deadline.getTime() <= Date.now()) break;
            sessionDeadline = Math.min(sessionDeadline, check.principal.deadline.getTime());
            lastCheck = Date.now();
          }
          const status = await service.getConfigChangeEvents({
            ctx: staffContext(context),
            changeId,
            ...(cursor ? { afterEventId: cursor } : {})
          });
          if (status.sequence !== lastSequence || status.events.length > 0) {
            for (const event of status.events) {
              response.write(sseEvent(event));
              cursor = event.eventId;
            }
            lastSequence = status.sequence;
          } else {
            response.write(': heartbeat\n\n');
          }
          if (terminalStates.has(status.state)) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
        }
      } catch (error) {
        if (!response.headersSent) fail(response, context, error);
      } finally {
        request.off('close', onClose);
        if (!response.writableEnded) response.end();
      }
    },
    'DELETE config-changes/:changeId': async (context, _request, response) => {
      if (!(await flags(deps, context, response, ['console_read', 'workflow_write']))) return;
      if (!operationsAvailable(service, context, response)) return;
      const changeId = context.params[0];
      if (!changeId) return sendError(response, context.requestId, 400, 'INVALID_REQUEST');
      const result = await safeWrite(deps, context, response, async () => {
        await service.deleteConfigChange({ ctx: staffContext(context), changeId });
      });
      if (result) response.status(204).end();
    }
  };
}
