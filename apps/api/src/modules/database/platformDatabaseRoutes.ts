import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { DatabaseTargetId } from '../../../../../packages/contracts/src/databaseExplorer.js';
import { databaseExplorerCommandSchemas } from '../../../../../packages/contracts/src/databaseExplorerSchemas.js';
import type { GrantSubject, GrantView, StaffOpsContext } from '../../../../../packages/contracts/src/platformOpsGrants.js';
import type { PlatformWorkerCommand, WorkerResponseV2 } from '../../../../../packages/contracts/src/workerProtocol.js';
import { opsGrantDigest } from '../auth/platformGrantService.js';
import type { PrivilegedOperationService } from '../audit/privilegedOperationService.js';
import { DatabaseRelatedRowsQueryBodySchema, DatabaseRowsQueryBodySchema, TargetIdParamSchema } from './databaseSchemas.js';
import { createPlatformSqlReadPreview, PlatformSqlReadPreviewError } from '../sql/platformSqlReadPreview.js';
import { SqlWorkerClientError } from '../sql/workerClient.js';
import { requireFlags, runWrite, sendError, type BrokerHandlerMap } from '../../broker/routes/context.js';
import type { BrokerContext } from '../../broker/routes/context.js';
import type { BrokerDependencies } from '../../broker/brokerDependencies.js';

const reasonSchema = z.string().trim().min(3).max(1_000);
const revealBodySchema = z.object({ targetId: z.enum(['edutrack_production', 'ops']), reason: reasonSchema }).strict();
const sqlBodySchema = z.object({ targetId: z.enum(['edutrack_production', 'ops']), sql: z.string().trim().min(1).max(65_536), reason: reasonSchema }).strict();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type Activation = { grantId: string; expiresAt: number; activationId: string; reasonCode: string };
const databaseFailureLogTimes = new Map<string, number>();

export type PlatformDatabaseRouteDependencies = {
  worker: {
    platformCommand(input: Omit<PlatformWorkerCommand, 'protocolVersion' | 'commandId' | 'issuedAt' | 'nonce' | 'signature'>): Promise<WorkerResponseV2>;
  };
  operations: Pick<PrivilegedOperationService, 'admitPrivilegedOperation' | 'completePrivilegedOperation'>;
  now?: () => Date;
} & Pick<BrokerDependencies, 'flags' | 'admission' | 'identities'>;

function staffContext(context: BrokerContext): StaffOpsContext {
  return {
    principal: context.principal.ref,
    sid: context.principal.sid,
    deadline: context.principal.deadline,
    maintenanceGeneration: context.gate.maintenance_generation,
    requestId: context.requestId
  };
}

function piiSubject(targetId: DatabaseTargetId): GrantSubject {
  return {
    capability: 'database_pii',
    targetKey: targetId,
    subjectDigest: opsGrantDigest(`ops-grant-subject-v1\ndatabase_pii\n${targetId}\npolicy=1`)
  };
}

function grantView(grantId: string, subject: GrantSubject, context: StaffOpsContext): GrantView {
  return { grantId, subject, reusable: true, expiresAt: context.deadline.toISOString() };
}

function reasonCode(reason: string): string {
  return `REASON_SHA256_${createHash('sha256').update(reason.trim(), 'utf8').digest('hex').toUpperCase()}`;
}

function workerStatus(code: string): number {
  if (code === 'COLUMN_ACCESS_DENIED' || code === 'DATABASE_DATA_PERMISSION_DENIED' || code === 'WORKER_COMMAND_DENIED') return 403;
  if (/INVALID|READ_ONLY_REQUIRED/u.test(code)) return 400;
  if (/UNAVAILABLE|STALE|TIMEOUT|TOO_LARGE|DISABLED/u.test(code)) return 503;
  return 500;
}

function safeWorkerCode(value: unknown): string {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(value)
    ? value
    : 'SQL_WORKER_PROTOCOL_ERROR';
}

function logDatabaseFailure(code: string, requestId: string): void {
  const now = Date.now();
  const previous = databaseFailureLogTimes.get(code) ?? 0;
  if (now - previous < 60_000) return;
  databaseFailureLogTimes.set(code, now);
  if (databaseFailureLogTimes.size > 100) databaseFailureLogTimes.clear();
  process.stderr.write(`ops-broker database code=${code} requestId=${requestId}\n`);
}

function sendOperationError(error: unknown, context: BrokerContext, response: Response): void {
  if (error instanceof PlatformSqlReadPreviewError) {
    const code = safeWorkerCode(error.code);
    if (error.status >= 500) logDatabaseFailure(code, context.requestId);
    sendError(response, context.requestId, error.status, code);
    return;
  }
  if (error instanceof SqlWorkerClientError) {
    logDatabaseFailure(error.code, context.requestId);
    sendError(response, context.requestId, 503, error.code);
    return;
  }
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z][A-Z0-9_]{0,79}$/u.test(message)) {
    const status = /GRANT|FACTOR|TOTP|SESSION/u.test(message) ? 403 : 503;
    if (status >= 500) logDatabaseFailure(safeWorkerCode(message), context.requestId);
    sendError(response, context.requestId, status, message);
    return;
  }
  logDatabaseFailure('PRIVILEGED_OPERATION_UNAVAILABLE', context.requestId);
  sendError(response, context.requestId, 503, 'PRIVILEGED_OPERATION_UNAVAILABLE');
}

function body<T>(request: Request, response: Response, context: BrokerContext, schema: z.ZodType<T>): T | undefined {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '');
  } catch {
    sendError(response, context.requestId, 400, 'INVALID_REQUEST');
    return undefined;
  }
  const parsed = schema.safeParse(parsedJson);
  if (!parsed.success) {
    sendError(response, context.requestId, 400, 'INVALID_REQUEST');
    return undefined;
  }
  return parsed.data;
}

function targetParam(context: BrokerContext, response: Response): DatabaseTargetId | undefined {
  const parsed = TargetIdParamSchema.safeParse(context.params[0]);
  if (!parsed.success) {
    sendError(response, context.requestId, 400, 'DATABASE_TARGET_INVALID');
    return undefined;
  }
  return parsed.data;
}

async function command<T>(input: {
  worker: PlatformDatabaseRouteDependencies['worker'];
  context: BrokerContext;
  capability: 'database_read' | 'database_pii';
  targetId?: DatabaseTargetId;
  kind: 'database.targets' | 'database.schema' | 'database.rows' | 'database.relatedRows';
  payload: unknown;
  schema: z.ZodType<T>;
  response: Response;
}): Promise<T | undefined> {
  const { context } = input;
  let result: WorkerResponseV2;
  try {
    result = await input.worker.platformCommand({
      actor: {
        kind: 'platform_staff',
        authUid: context.principal.ref.authUid,
        sessionRef: context.principal.ref.sessionRef,
        capability: input.capability,
        ...(input.targetId ? { targetId: input.targetId } : {})
      },
      kind: input.kind,
      payload: input.payload
    });
  } catch (error) {
    const code = error instanceof SqlWorkerClientError ? error.code : 'SQL_WORKER_UNAVAILABLE';
    logDatabaseFailure(code, context.requestId);
    sendError(input.response, context.requestId, 503, code);
    return undefined;
  }
  if (!result.ok) {
    const code = safeWorkerCode(result.error.code);
    const status = workerStatus(code);
    if (status >= 500) logDatabaseFailure(code, context.requestId);
    sendError(input.response, context.requestId, status === 500 ? 503 : status, status === 500 ? 'DATABASE_WORKER_ERROR' : code);
    return undefined;
  }
  const parsed = input.schema.safeParse(result.result);
  if (!parsed.success) {
    logDatabaseFailure('WORKER_DATABASE_RESPONSE_INVALID', context.requestId);
    sendError(input.response, context.requestId, 503, 'WORKER_DATABASE_RESPONSE_INVALID');
    return undefined;
  }
  return parsed.data;
}

function operationGrant(input: {
  context: BrokerContext;
  operationId: string;
  targetId: DatabaseTargetId;
  subject: GrantSubject;
  grantId: string;
  reason?: string;
  reasonCode?: string;
}) {
  const ctx = staffContext(input.context);
  return {
    operationId: input.operationId,
    actor: ctx.principal,
    action: input.subject.capability === 'database_pii' ? 'database_pii' as const : 'sql_read_preview' as const,
    safeTarget: input.targetId,
    subjectDigest: input.subject.subjectDigest,
    requestId: ctx.requestId,
    reasonCode: input.reasonCode ?? reasonCode(input.reason ?? 'user-request'),
    grant: grantView(input.grantId, input.subject, ctx),
    grantContext: ctx
  };
}

export function createPlatformDatabaseRoutes(
  input: PlatformDatabaseRouteDependencies
): BrokerHandlerMap {
  const activePii = new Map<string, Activation>();
  const now = input.now ?? (() => new Date());
  const sqlRead = createPlatformSqlReadPreview({ worker: input.worker, operations: input.operations, now });
  const handlers: BrokerHandlerMap = {
    'GET database/targets': async (context, _request, response) => {
      if (!(await requireFlags(input, context, response, ['console_read']))) return;
      const result = await command({ worker: input.worker, context, capability: 'database_read', kind: 'database.targets', payload: {}, schema: databaseExplorerCommandSchemas['database.targets'].result, response });
      if (result) response.status(200).json({ targets: result });
    },
    'GET database/:targetId/schema': async (context, _request, response) => {
      if (!(await requireFlags(input, context, response, ['console_read']))) return;
      const targetId = targetParam(context, response);
      if (!targetId) return;
      const result = await command({ worker: input.worker, context, capability: 'database_read', targetId, kind: 'database.schema', payload: { targetId }, schema: databaseExplorerCommandSchemas['database.schema'].result, response });
      if (result) response.status(200).json(result);
    },
    'POST database/:targetId/rows/query': async (context, request, response) => {
      if (!(await requireFlags(input, context, response, ['console_read']))) return;
      const targetId = targetParam(context, response);
      if (!targetId) return;
      const parsed = body(request, response, context, DatabaseRowsQueryBodySchema);
      if (!parsed) return;
      const query = { ...parsed, targetId };
      const activationKey = `${context.principal.ref.sessionRef}:${targetId}`;
      const activation = activePii.get(activationKey);
      const revealed = parsed.piiMode === 'revealed' && Boolean(activation && activation.expiresAt > now().getTime());
      if (activation && activation.expiresAt <= now().getTime()) activePii.delete(activationKey);
      if (revealed && !context.gate.freeze) {
        const admitted = await runWrite(input, context, response, async () => {
          const operationId = randomUUID();
          const subject = piiSubject(targetId);
          try {
            await input.operations.admitPrivilegedOperation(operationGrant({ context, operationId, targetId, subject, grantId: activation!.grantId, reasonCode: activation!.reasonCode }));
          } catch {
            activePii.delete(activationKey);
            return command({ worker: input.worker, context, capability: 'database_read', targetId, kind: 'database.rows', payload: { ...query, piiMode: 'masked' }, schema: databaseExplorerCommandSchemas['database.rows'].result, response });
          }
          try {
            const rows = await command({ worker: input.worker, context, capability: 'database_pii', targetId, kind: 'database.rows', payload: query, schema: databaseExplorerCommandSchemas['database.rows'].result, response });
            if (!rows) {
              await input.operations.completePrivilegedOperation({ operationId, phase: 'failed', resultCode: 'DATABASE_QUERY_FAILED', observedAt: now() });
              return undefined;
            }
            await input.operations.completePrivilegedOperation({ operationId, phase: 'succeeded', resultCode: 'DATABASE_PII_READ_SUCCEEDED', observedAt: now() });
            return rows;
          } catch (error) {
            try { await input.operations.completePrivilegedOperation({ operationId, phase: 'failed', resultCode: 'DATABASE_PII_READ_FAILED', observedAt: now() }); } catch { /* fail closed */ }
            throw error;
          }
        });
        if (admitted?.value) response.status(200).json(admitted.value);
        return;
      }
      const result = await command({ worker: input.worker, context, capability: 'database_read', targetId, kind: 'database.rows', payload: { ...query, piiMode: 'masked' }, schema: databaseExplorerCommandSchemas['database.rows'].result, response });
      if (result) response.status(200).json(result);
    },
    'POST database/:targetId/relations/query': async (context, request, response) => {
      if (!(await requireFlags(input, context, response, ['console_read']))) return;
      const targetId = targetParam(context, response);
      if (!targetId) return;
      const parsed = body(request, response, context, DatabaseRelatedRowsQueryBodySchema);
      if (!parsed) return;
      const query = { ...parsed, targetId };
      const activationKey = `${context.principal.ref.sessionRef}:${targetId}`;
      const activation = activePii.get(activationKey);
      const revealed = parsed.piiMode === 'revealed' && Boolean(activation && activation.expiresAt > now().getTime());
      if (activation && activation.expiresAt <= now().getTime()) activePii.delete(activationKey);
      if (revealed && !context.gate.freeze) {
        const admitted = await runWrite(input, context, response, async () => {
          const operationId = randomUUID();
          const subject = piiSubject(targetId);
          try {
            await input.operations.admitPrivilegedOperation(operationGrant({ context, operationId, targetId, subject, grantId: activation!.grantId, reasonCode: activation!.reasonCode }));
          } catch {
            activePii.delete(activationKey);
            return command({ worker: input.worker, context, capability: 'database_read', targetId, kind: 'database.relatedRows', payload: { ...query, piiMode: 'masked' }, schema: databaseExplorerCommandSchemas['database.relatedRows'].result, response });
          }
          try {
            const rows = await command({ worker: input.worker, context, capability: 'database_pii', targetId, kind: 'database.relatedRows', payload: query, schema: databaseExplorerCommandSchemas['database.relatedRows'].result, response });
            if (!rows) {
              await input.operations.completePrivilegedOperation({ operationId, phase: 'failed', resultCode: 'DATABASE_QUERY_FAILED', observedAt: now() });
              return undefined;
            }
            await input.operations.completePrivilegedOperation({ operationId, phase: 'succeeded', resultCode: 'DATABASE_PII_READ_SUCCEEDED', observedAt: now() });
            return rows;
          } catch (error) {
            try { await input.operations.completePrivilegedOperation({ operationId, phase: 'failed', resultCode: 'DATABASE_PII_READ_FAILED', observedAt: now() }); } catch { /* fail closed */ }
            throw error;
          }
        });
        if (admitted?.value) response.status(200).json(admitted.value);
        return;
      }
      const result = await command({ worker: input.worker, context, capability: 'database_read', targetId, kind: 'database.relatedRows', payload: { ...query, piiMode: 'masked' }, schema: databaseExplorerCommandSchemas['database.relatedRows'].result, response });
      if (result) response.status(200).json(result);
    },
    'POST database/pii-reveal': async (context, request, response) => {
      if (!(await requireFlags(input, context, response, ['console_read', 'workflow_write', 'reveal_pii']))) return;
      const parsed = body(request, response, context, revealBodySchema);
      if (!parsed) return;
      const grantId = request.get('x-ops-grant-id');
      if (!grantId || !UUID.test(grantId)) return sendError(response, context.requestId, 403, 'GRANT_REQUIRED');
      try {
        const admitted = await runWrite(input, context, response, async () => {
          const ctx = staffContext(context);
          const operationId = randomUUID();
          const subject = piiSubject(parsed.targetId);
          await input.operations.admitPrivilegedOperation(operationGrant({ context, operationId, targetId: parsed.targetId, subject, grantId, reason: parsed.reason }));
          const expiresAt = new Date(Math.min(now().getTime() + 10 * 60_000, ctx.deadline.getTime()));
          const activationId = randomUUID();
          activePii.set(`${context.principal.ref.sessionRef}:${parsed.targetId}`, { grantId, expiresAt: expiresAt.getTime(), activationId, reasonCode: reasonCode(parsed.reason) });
          try {
            await input.operations.completePrivilegedOperation({ operationId, phase: 'succeeded', resultCode: 'DATABASE_PII_ACTIVATED', observedAt: now() });
          } catch (error) {
            activePii.delete(`${context.principal.ref.sessionRef}:${parsed.targetId}`);
            throw error;
          }
          return { activationId, expiresAt: expiresAt.toISOString() };
        });
        if (admitted) response.status(200).json(admitted.value);
      } catch (error) {
        sendOperationError(error, context, response);
      }
    },
    'DELETE database/pii-reveal': async (context, _request, response) => {
      const keyPrefix = `${context.principal.ref.sessionRef}:`;
      for (const key of activePii.keys()) if (key.startsWith(keyPrefix)) activePii.delete(key);
      const admitted = await runWrite(input, context, response, async () => undefined);
      if (admitted) response.status(204).end();
    },
    'POST sql/read-preview': async (context, request, response) => {
      if (!(await requireFlags(input, context, response, ['console_read', 'workflow_write', 'sql_read_preview']))) return;
      const parsed = body(request, response, context, sqlBodySchema);
      if (!parsed) return;
      const grantId = request.get('x-ops-grant-id');
      if (!grantId || !UUID.test(grantId)) return sendError(response, context.requestId, 403, 'GRANT_REQUIRED');
      try {
        const admitted = await runWrite(input, context, response, () => sqlRead.preview({ ctx: staffContext(context), ...parsed, grantId }));
        if (admitted) response.status(200).json(admitted.value);
      } catch (error) {
        sendOperationError(error, context, response);
      }
    }
  };
  return handlers;
}

/** Keeps the known broker routes mounted when the SQL worker feature is not configured. */
export function createPlatformDatabaseDisabledRoutes(
  dependencies: Pick<BrokerDependencies, 'flags'>
): BrokerHandlerMap {
  const disabled = (requiredFlags: readonly string[]): BrokerHandlerMap[string] =>
    async (context, _request, response) => {
      if (!(await requireFlags(dependencies, context, response, requiredFlags))) return;
      logDatabaseFailure('DATABASE_EXPLORER_DISABLED', context.requestId);
      sendError(response, context.requestId, 503, 'DATABASE_EXPLORER_DISABLED');
    };
  const consoleRead = disabled(['console_read']);
  return {
    'GET database/targets': consoleRead,
    'GET database/:targetId/schema': consoleRead,
    'POST database/:targetId/rows/query': consoleRead,
    'POST database/:targetId/relations/query': consoleRead,
    'POST database/pii-reveal': disabled(['console_read', 'workflow_write', 'reveal_pii']),
    'DELETE database/pii-reveal': disabled([]),
    'POST sql/read-preview': disabled(['console_read', 'workflow_write', 'sql_read_preview'])
  };
}
