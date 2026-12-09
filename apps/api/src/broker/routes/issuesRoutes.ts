import { z } from 'zod';

import { IssueInboxInputError, type IssueInboxFilter } from '../../modules/issues/postgresIssueInbox.js';
import type { BrokerDependencies } from '../brokerDependencies.js';
import {
  parseJsonBody,
  READ_FLAGS,
  requireFlags,
  runWrite,
  sendError,
  WRITE_FLAGS,
  type BrokerHandlerMap
} from './context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const statusBody = z
  .object({ status: z.enum(['acknowledged', 'investigating', 'resolved', 'ignored']) })
  .strict();
const commentBody = z.object({ comment: z.string().trim().min(1).max(2_000) }).strict();
const assignBody = z.object({ assignee: z.union([z.literal('self'), z.null()]) }).strict();

const QUERY_KEYS = new Set([
  'limit', 'cursor', 'from', 'to', 'source', 'severity', 'status', 'release', 'route', 'requestId', 'q'
]);

function single(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null; // null = repeated/object value, rejected
}

function list(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  const parts = Array.isArray(value) ? value : [value];
  if (!parts.every((part): part is string => typeof part === 'string')) return null;
  return parts.flatMap((part) => part.split(',')).filter((part) => part !== '');
}

/** Maps the query string to the OM-16 inbox input; undefined = invalid. */
export function parseIssueListQuery(
  query: Record<string, unknown>
): { limit: number; cursor?: string; filter: IssueInboxFilter } | undefined {
  if (Object.keys(query).some((key) => !QUERY_KEYS.has(key))) return undefined;
  const limitText = single(query.limit);
  const cursor = single(query.cursor);
  const fromText = single(query.from);
  const toText = single(query.to);
  const release = single(query.release);
  const route = single(query.route);
  const requestId = single(query.requestId);
  const q = single(query.q);
  const source = list(query.source);
  const severity = list(query.severity);
  const status = list(query.status);
  if ([limitText, cursor, fromText, toText, release, route, requestId, q, source, severity, status].includes(null)) {
    return undefined;
  }
  let limit = 50;
  if (typeof limitText === 'string') {
    if (!/^\d{1,3}$/u.test(limitText) || Number(limitText) < 1) return undefined;
    limit = Number(limitText);
  }
  const filter: IssueInboxFilter = {};
  for (const [name, text] of [['from', fromText], ['to', toText]] as const) {
    if (text === undefined || text === null) continue;
    const date = new Date(text);
    if (!Number.isFinite(date.getTime())) return undefined;
    filter[name] = date;
  }
  if (source?.length) filter.source = source;
  if (severity?.length) filter.severity = severity;
  if (status?.length) filter.status = status;
  if (typeof release === 'string') filter.release = release;
  if (typeof route === 'string') filter.route = route;
  if (typeof requestId === 'string') filter.requestId = requestId;
  if (typeof q === 'string') filter.q = q;
  return { limit, ...(typeof cursor === 'string' ? { cursor } : {}), filter };
}

export function createIssuesRoutes(
  deps: Pick<BrokerDependencies, 'flags' | 'issues' | 'workflow' | 'admission' | 'identities'>
): BrokerHandlerMap {
  return {
    'GET issues': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      const input = parseIssueListQuery(request.query as Record<string, unknown>);
      if (!input) {
        sendError(response, context.requestId, 400, 'INVALID_REQUEST');
        return;
      }
      try {
        response.status(200).json(await deps.issues.list(input));
      } catch (error) {
        if (error instanceof IssueInboxInputError) {
          sendError(response, context.requestId, 400, error.code);
          return;
        }
        throw error;
      }
    },
    'GET issues/:issueId': async (context, _request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      const issueId = context.params[0] ?? '';
      const detail = UUID.test(issueId) ? await deps.issues.detail(issueId) : null;
      if (!detail) {
        sendError(response, context.requestId, 404, 'ISSUE_NOT_FOUND');
        return;
      }
      response.status(200).json(detail);
    },
    'PATCH issues/:issueId/status': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, WRITE_FLAGS))) return;
      const body = parseJsonBody(request, response, context.requestId, statusBody);
      if (!body) return;
      const issueId = context.params[0] ?? '';
      if (!UUID.test(issueId)) return sendError(response, context.requestId, 404, 'ISSUE_NOT_FOUND');
      const result = await runWrite(deps, context, response, () =>
        deps.workflow.transition({ issueId, status: body.status, actor: context.principal.ref })
      );
      if (result) finish(response, context.requestId, result.value);
    },
    'POST issues/:issueId/comments': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, WRITE_FLAGS))) return;
      const body = parseJsonBody(request, response, context.requestId, commentBody);
      if (!body) return;
      const issueId = context.params[0] ?? '';
      if (!UUID.test(issueId)) return sendError(response, context.requestId, 404, 'ISSUE_NOT_FOUND');
      const result = await runWrite(deps, context, response, () =>
        deps.workflow.comment({ issueId, comment: body.comment, actor: context.principal.ref })
      );
      if (result) finish(response, context.requestId, result.value);
    },
    'POST issues/:issueId/assign': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, WRITE_FLAGS))) return;
      const body = parseJsonBody(request, response, context.requestId, assignBody);
      if (!body) return;
      const issueId = context.params[0] ?? '';
      if (!UUID.test(issueId)) return sendError(response, context.requestId, 404, 'ISSUE_NOT_FOUND');
      const result = await runWrite(deps, context, response, () =>
        deps.workflow.assign({
          issueId,
          actor: context.principal.ref,
          assignee: body.assignee === 'self' ? context.principal.ref : null
        })
      );
      if (result) finish(response, context.requestId, result.value);
    }
  };
}

function finish(
  response: Parameters<typeof sendError>[0],
  requestId: string,
  changed: boolean
): void {
  if (!changed) {
    sendError(response, requestId, 404, 'ISSUE_NOT_FOUND');
    return;
  }
  response.status(200).json({ ok: true });
}
