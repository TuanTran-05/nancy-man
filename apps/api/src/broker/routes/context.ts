// Shared plumbing of the broker route handlers (OM-12d).
import type { Request, Response } from 'express';
import type { z } from 'zod';

import { admitWrite, isFreezeError } from '../../runtime/freezeGate.js';
import type { BrokerDependencies } from '../brokerDependencies.js';
import type { BrokerPrincipal, SystemGate } from '../platformAuthorizer.js';
import type { BrokerRouteEntry } from '../routeTable.js';

export type BrokerContext = {
  principal: BrokerPrincipal;
  gate: SystemGate;
  requestId: string;
  entry: BrokerRouteEntry;
  params: string[];
};

export type BrokerHandler = (context: BrokerContext, request: Request, response: Response) => Promise<void>;
export type BrokerHandlerMap = Record<string, BrokerHandler>;

const SAFE_MESSAGES: Record<string, string> = {
  FEATURE_DISABLED: 'This feature is not enabled.',
  GLOBAL_WRITE_FREEZE: 'Writes are temporarily frozen.',
  INVALID_REQUEST: 'The request is not valid.',
  NOT_FOUND: 'Not found.',
  ISSUE_NOT_FOUND: 'Issue not found.',
  FLAGS_UNAVAILABLE: 'Feature flags are unavailable.',
  UPSTREAM_UNAVAILABLE: 'A required service is unavailable.',
  DATABASE_EXPLORER_DISABLED: 'The database explorer is not enabled.',
  DATABASE_TARGET_DISABLED: 'This database target is not enabled.',
  SQL_WORKER_UNAVAILABLE: 'The database worker is unavailable.',
  SQL_WORKER_TIMEOUT: 'The database worker did not respond in time.',
  SQL_WORKER_PROTOCOL_ERROR: 'The database worker returned an invalid response.',
  DATABASE_WORKER_ERROR: 'The database worker could not complete the request.',
  INTERNAL_ERROR: 'Unexpected error.'
};

export function sendError(
  response: Response,
  requestId: string,
  status: number,
  code: string,
  safeMessage?: string
): void {
  response.status(status).json({ code, safeMessage: safeMessage ?? SAFE_MESSAGES[code] ?? code, requestId });
}

/** Resolves the flags a route needs; answers 404/503 itself and returns false when the route must stop. */
export async function requireFlags(
  deps: Pick<BrokerDependencies, 'flags'>,
  context: BrokerContext,
  response: Response,
  names: readonly string[]
): Promise<boolean> {
  let flags: Record<string, boolean>;
  try {
    flags = await deps.flags.read();
  } catch {
    sendError(response, context.requestId, 503, 'FLAGS_UNAVAILABLE');
    return false;
  }
  if (names.some((name) => flags[name] !== true)) {
    sendError(response, context.requestId, 404, 'FEATURE_DISABLED');
    return false;
  }
  return true;
}

export const READ_FLAGS = ['console_read'] as const;
export const WRITE_FLAGS = ['console_read', 'workflow_write'] as const;

/**
 * Runs a broker mutation: authorizer gate view first (cheap 503), then the authoritative
 * withWriteAdmission({kind:'workflow'}) and the staff identity upsert inside it.
 * Returns undefined after answering 503 itself when frozen.
 */
export async function runWrite<T>(
  deps: Pick<BrokerDependencies, 'admission' | 'identities'>,
  context: BrokerContext,
  response: Response,
  work: () => Promise<T>
): Promise<{ value: T } | undefined> {
  if (context.gate.freeze) {
    sendError(response, context.requestId, 503, 'GLOBAL_WRITE_FREEZE');
    return undefined;
  }
  try {
    const value = await admitWrite(deps.admission, {
      kind: 'workflow',
      owner: `broker:${context.requestId}`,
      work: async () => {
        await deps.identities.upsert(context.principal.ref.authUid, context.principal.displayName ?? null);
        return work();
      }
    });
    return { value };
  } catch (error) {
    if (isFreezeError(error)) {
      sendError(response, context.requestId, 503, 'GLOBAL_WRITE_FREEZE');
      return undefined;
    }
    throw error;
  }
}

/** Parses the raw JSON body; answers 400 and returns undefined when it is not valid. */
export function parseJsonBody<T>(
  request: Request,
  response: Response,
  requestId: string,
  schema: z.ZodType<T>
): T | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '');
  } catch {
    sendError(response, requestId, 400, 'INVALID_REQUEST');
    return undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    sendError(response, requestId, 400, 'INVALID_REQUEST');
    return undefined;
  }
  return parsed.data;
}
