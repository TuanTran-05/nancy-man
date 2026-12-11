import { z } from 'zod';

import type { StaffOpsContext } from '../../../../../packages/contracts/src/platformOpsGrants.js';
import type { BrokerDependencies } from '../../broker/brokerDependencies.js';
import { toStaffOpsContext } from '../auth/platformGrantService.js';
import type { BrokerPrincipal, SystemGate } from '../../broker/platformAuthorizer.js';
import { READ_FLAGS, requireFlags, sendError, type BrokerHandlerMap } from '../../broker/routes/context.js';

const ACTIONS = [
  'totp_reset',
  'variables_reveal',
  'variables_apply',
  'database_pii',
  'sql_read_preview',
  'sql_write'
] as const;
const ACTION = z.enum(ACTIONS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ISO_DATE = z.string().datetime({ offset: true });

export type OpsAuditListItem = {
  operationId: string;
  occurredAt: string;
  actorDisplay: string;
  action: (typeof ACTIONS)[number];
  safeTarget: string;
  status: 'requested' | 'succeeded' | 'failed' | 'unknown';
  notification: 'pending' | 'sent' | 'ambiguous' | 'unavailable';
};

export type OpsAuditListInput = {
  ctx: StaffOpsContext;
  from?: string;
  to?: string;
  after?: string;
  limit?: number;
  action?: string;
};

export type OpsAuditListPage = {
  items: readonly OpsAuditListItem[];
  nextCursor: string | null;
};

export type BrokerPrivilegedAuditReader = {
  listOpsAudit(input: OpsAuditListInput): Promise<OpsAuditListPage>;
};

const filtersSchema = z.object({
  from: ISO_DATE.optional(),
  to: ISO_DATE.optional(),
  after: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^\d{1,3}$/u).optional(),
  action: ACTION.optional()
}).strict();

const itemSchema = z.object({
  operationId: z.string().regex(UUID_RE),
  occurredAt: ISO_DATE,
  actorDisplay: z.string().max(512),
  action: ACTION,
  safeTarget: z.string().min(1).max(512),
  status: z.enum(['requested', 'succeeded', 'failed', 'unknown']),
  notification: z.enum(['pending', 'sent', 'ambiguous', 'unavailable'])
}).strict();

type QueryValue = string | undefined | null;

function singleQueryValue(value: unknown): QueryValue {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

function sixCalendarMonthsAgo(now: Date): Date {
  const originalDay = now.getUTCDate();
  const cutoff = new Date(now);
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 6);
  const lastDay = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate();
  cutoff.setUTCDate(Math.min(originalDay, lastDay));
  return cutoff;
}

function safeActorDisplay(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 80) || 'Unknown actor';
}

function safeTarget(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 120);
}

function publicItem(value: unknown): OpsAuditListItem | null {
  const parsed = itemSchema.safeParse(value);
  if (!parsed.success) return null;
  const occurredAt = new Date(parsed.data.occurredAt);
  const target = safeTarget(parsed.data.safeTarget);
  if (!Number.isFinite(occurredAt.getTime()) || !target) return null;
  return {
    operationId: parsed.data.operationId,
    occurredAt: occurredAt.toISOString(),
    actorDisplay: safeActorDisplay(parsed.data.actorDisplay),
    action: parsed.data.action,
    safeTarget: target,
    status: parsed.data.status,
    notification: parsed.data.notification
  };
}

export function createPrivilegedAuditRoutes(
  deps: Pick<BrokerDependencies, 'flags' | 'privilegedAudit'>,
  now: () => Date = () => new Date()
): BrokerHandlerMap {
  return {
    'GET audit': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      if (!deps.privilegedAudit) {
        sendError(response, context.requestId, 503, 'AUDIT_UNAVAILABLE');
        return;
      }

      const raw = {
        from: singleQueryValue(request.query.from),
        to: singleQueryValue(request.query.to),
        after: singleQueryValue(request.query.after),
        limit: singleQueryValue(request.query.limit),
        action: singleQueryValue(request.query.action)
      };
      if (Object.values(raw).some((value) => value === null)) {
        sendError(response, context.requestId, 400, 'INVALID_REQUEST');
        return;
      }
      const parsed = filtersSchema.safeParse(raw);
      if (!parsed.success) {
        sendError(response, context.requestId, 400, 'INVALID_REQUEST');
        return;
      }

      const currentTime = now();
      if (!Number.isFinite(currentTime.getTime())) {
        sendError(response, context.requestId, 503, 'AUDIT_UNAVAILABLE');
        return;
      }
      const cutoff = sixCalendarMonthsAgo(currentTime);
      const requestedFrom = parsed.data.from ? new Date(parsed.data.from) : cutoff;
      const from = requestedFrom < cutoff ? cutoff : requestedFrom;
      const requestedTo = parsed.data.to ? new Date(parsed.data.to) : currentTime;
      const to = requestedTo > currentTime ? currentTime : requestedTo;
      const limit = parsed.data.limit === undefined ? 50 : Number(parsed.data.limit);
      if (limit < 1 || limit > 100 || from > to) {
        sendError(response, context.requestId, 400, 'INVALID_REQUEST');
        return;
      }

      let page: OpsAuditListPage;
      try {
        const gate: SystemGate = context.gate;
        page = await deps.privilegedAudit.listOpsAudit({
          ctx: toStaffOpsContext({
            principal: context.principal as BrokerPrincipal,
            gate,
            requestId: context.requestId
          }),
          from: from.toISOString(),
          to: to.toISOString(),
          ...(parsed.data.after ? { after: parsed.data.after } : {}),
          limit,
          ...(parsed.data.action ? { action: parsed.data.action } : {})
        });
      } catch {
        sendError(response, context.requestId, 503, 'AUDIT_UNAVAILABLE');
        return;
      }

      if (
        !page ||
        !Array.isArray(page.items) ||
        page.items.length > limit ||
        !(page.nextCursor === null || (typeof page.nextCursor === 'string' && page.nextCursor.length <= 512))
      ) {
        sendError(response, context.requestId, 503, 'AUDIT_UNAVAILABLE');
        return;
      }
      const items = page.items.map(publicItem);
      if (items.some((item) => item === null)) {
        sendError(response, context.requestId, 503, 'AUDIT_UNAVAILABLE');
        return;
      }
      response.status(200).json({ items, nextCursor: page.nextCursor });
    }
  };
}
