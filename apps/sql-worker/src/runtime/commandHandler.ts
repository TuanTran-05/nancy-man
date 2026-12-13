import type { DatabaseTargetId } from '../../../../packages/contracts/src/databaseExplorer.js';
import { isDatabaseTargetId } from '../../../../packages/contracts/src/databaseExplorer.js';
import type {
  PlatformSqlWorkerActor,
  SqlWorkerActor,
  WorkerCommand
} from '../../../../packages/contracts/src/workerProtocol.js';
import type { DatabaseSchemaSnapshot } from '../../../../packages/contracts/src/databaseSchema.js';
import type {
  DatabaseRelatedRowsRequest,
  DatabaseRowsRequest
} from '../../../../packages/contracts/src/databaseExplorer.js';
import {
  databaseExplorerCommandSchemas,
  databaseRelatedRowsPayloadSchema,
  databaseRowsPayloadSchema,
  databaseSchemaPayloadSchema,
  databaseTargetsPayloadSchema,
  platformSqlReadPayloadSchema
} from '../../../../packages/contracts/src/databaseExplorerSchemas.js';
import type { ZodType } from 'zod';
import type { ReservationVerifierDecision } from '../../../../packages/security/src/reservationVerifierProtocol.js';

import { classifyReadOnlySql } from '../execution/readClassification.js';
import { classifyMutationSql } from '../execution/mutationClassification.js';

type ReadWorker =
  | { enabled: false }
  | {
      enabled: true;
      preview: (input: { sql: string; maxRows?: number }) => Promise<unknown>;
      schema: () => Promise<DatabaseSchemaSnapshot>;
    };

type MutationWorker =
  | { enabled: false }
  | {
      enabled: true;
      preview: (input: {
        executionId: string;
        executionKey: string;
        actorUserId: string;
        actorSessionId: string;
        reason: string;
        sql: string;
        maxChanges?: number;
      }) => Promise<unknown>;
    };

type ExplorerWorker =
  | { enabled: false; targets?: () => Promise<unknown> }
  | {
      enabled: true;
      targets?: () => Promise<unknown>;
      schema: (targetId: DatabaseTargetId) => Promise<unknown>;
      rows: (payload: DatabaseRowsRequest, actor: SqlWorkerActor | PlatformSqlWorkerActor) => Promise<unknown>;
      relatedRows: (payload: DatabaseRelatedRowsRequest, actor: SqlWorkerActor | PlatformSqlWorkerActor) => Promise<unknown>;
      previewRead?: (payload: { targetId: DatabaseTargetId; sql: string }) => Promise<unknown>;
    };

export class SqlWorkerCommandError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function parseExplorerPayload<T>(
  schema: ZodType<T>,
  payload: unknown,
  requiresTargetId = false
): T {
  const payloadRecord =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  const hasTargetId = payloadRecord !== undefined && 'targetId' in payloadRecord;
  const targetId = hasTargetId ? payloadRecord.targetId : undefined;
  if ((requiresTargetId && !hasTargetId) || (hasTargetId && !isDatabaseTargetId(targetId))) {
    throw new SqlWorkerCommandError('DATABASE_TARGET_INVALID');
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
  return parsed.data;
}

function validateExplorerResult<T>(schema: ZodType<T>, result: unknown): T {
  const parsed = schema.safeParse(result);
  if (!parsed.success) throw new SqlWorkerCommandError('WORKER_RESULT_INVALID');
  return parsed.data;
}

function readPayload(payload: unknown): { sql: string; maxRows?: number } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
  }
  const value = payload as { sql?: unknown; maxRows?: unknown };
  if (typeof value.sql !== 'string' || value.sql.trim().length === 0 || value.sql.length > 65_536) {
    throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
  }
  if (
    value.maxRows !== undefined &&
    (typeof value.maxRows !== 'number' ||
      !Number.isInteger(value.maxRows) ||
      value.maxRows < 1 ||
      value.maxRows > 500)
  ) {
    throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
  }
  return value.maxRows === undefined
    ? { sql: value.sql }
    : { sql: value.sql, maxRows: value.maxRows };
}

function mutationPayload(payload: unknown): {
  executionId: string;
  executionKey: string;
  reason: string;
  sql: string;
  maxChanges?: number;
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
  }
  const value = payload as {
    executionId?: unknown;
    executionKey?: unknown;
    reason?: unknown;
    sql?: unknown;
    maxChanges?: unknown;
  };
  if (
    typeof value.executionId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value.executionId
    ) ||
    typeof value.executionKey !== 'string' ||
    value.executionKey.length < 12 ||
    value.executionKey.length > 200 ||
    typeof value.reason !== 'string' ||
    value.reason.trim().length < 3 ||
    value.reason.trim().length > 2_000 ||
    typeof value.sql !== 'string' ||
    value.sql.trim().length === 0 ||
    value.sql.length > 65_536 ||
    (value.maxChanges !== undefined &&
      (typeof value.maxChanges !== 'number' ||
        !Number.isInteger(value.maxChanges) ||
        value.maxChanges < 1 ||
        value.maxChanges > 500))
  ) {
    throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
  }
  return value.maxChanges === undefined
    ? {
        executionId: value.executionId,
        executionKey: value.executionKey,
        reason: value.reason.trim(),
        sql: value.sql
      }
    : {
        executionId: value.executionId,
        executionKey: value.executionKey,
        reason: value.reason.trim(),
        sql: value.sql,
        maxChanges: value.maxChanges
      };
}

export function createSqlWorkerCommandHandler(input: {
  read: ReadWorker;
  mutation?: MutationWorker;
  explorer?: ExplorerWorker;
  verifyReservation?: (executionId: string) => Promise<ReservationVerifierDecision>;
}): {
  handle: (command: WorkerCommand) => Promise<unknown>;
}['handle'] {
  return async (command) => {
    if (command.protocolVersion === 2) {
      const actor = command.actor;
      if (actor.kind !== 'platform_staff') {
        throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
      }
      if (command.kind === 'database.targets') {
        if (actor.capability !== 'database_read' || actor.targetId !== undefined || !input.explorer?.targets) {
          throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        }
        parseExplorerPayload(databaseTargetsPayloadSchema, command.payload);
        return validateExplorerResult(
          databaseExplorerCommandSchemas['database.targets'].result,
          await input.explorer.targets()
        );
      }
      if (command.kind === 'sql.previewRead') {
        if (actor.capability !== 'sql_read_preview') {
          throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        }
        if (!input.explorer?.enabled) {
          throw new SqlWorkerCommandError('DATABASE_EXPLORER_DISABLED');
        }
        if (!input.explorer.previewRead) {
          throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        }
        const parsed = platformSqlReadPayloadSchema.safeParse(command.payload);
        if (!parsed.success || parsed.data.targetId !== actor.targetId) {
          throw new SqlWorkerCommandError('WORKER_COMMAND_INVALID');
        }
        return input.explorer.previewRead(parsed.data);
      }
      if (!input.explorer?.enabled) throw new SqlWorkerCommandError('DATABASE_EXPLORER_DISABLED');
      if (command.kind === 'database.schema') {
        if (actor.capability === 'sql_read_preview') throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        const payload = parseExplorerPayload(databaseSchemaPayloadSchema, command.payload, true);
        if (payload.targetId !== actor.targetId) throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        return validateExplorerResult(
          databaseExplorerCommandSchemas['database.schema'].result,
          await input.explorer.schema(payload.targetId)
        );
      }
      if (command.kind === 'database.rows') {
        const payload = parseExplorerPayload(databaseRowsPayloadSchema, command.payload, true) as unknown as DatabaseRowsRequest;
        if (payload.targetId !== actor.targetId || actor.capability === 'sql_read_preview') {
          throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        }
        if (payload.piiMode === 'revealed' && actor.capability !== 'database_pii') {
          throw new SqlWorkerCommandError('DATABASE_PII_REVEAL_REQUIRED');
        }
        return validateExplorerResult(
          databaseExplorerCommandSchemas['database.rows'].result,
          await input.explorer.rows(payload, actor)
        );
      }
      if (command.kind === 'database.relatedRows') {
        const payload = parseExplorerPayload(databaseRelatedRowsPayloadSchema, command.payload, true) as unknown as DatabaseRelatedRowsRequest;
        if (payload.targetId !== actor.targetId || actor.capability === 'sql_read_preview') {
          throw new SqlWorkerCommandError('WORKER_COMMAND_DENIED');
        }
        if (payload.piiMode === 'revealed' && actor.capability !== 'database_pii') {
          throw new SqlWorkerCommandError('DATABASE_PII_REVEAL_REQUIRED');
        }
        return validateExplorerResult(
          databaseExplorerCommandSchemas['database.relatedRows'].result,
          await input.explorer.relatedRows(payload, actor)
        );
      }
      throw new SqlWorkerCommandError('WORKER_COMMAND_UNSUPPORTED');
    }
    if (command.kind === 'schema.read') {
      if (!input.read.enabled) throw new SqlWorkerCommandError('SQL_READ_DISABLED');
      return input.read.schema();
    }
    if (command.kind === 'sql.classify') {
      return classifyReadOnlySql(readPayload(command.payload).sql);
    }
    if (command.kind === 'sql.classifyMutation') {
      return classifyMutationSql(readPayload(command.payload).sql);
    }
    if (command.kind === 'sql.previewRead') {
      if (!input.read.enabled) throw new SqlWorkerCommandError('SQL_READ_DISABLED');
      const payload = readPayload(command.payload);
      return input.read.preview(payload);
    }
    if (command.kind === 'sql.previewMutation') {
      if (!input.mutation || !input.mutation.enabled) {
        throw new SqlWorkerCommandError('SQL_MUTATION_DISABLED');
      }
      const payload = mutationPayload(command.payload);
      let reservation: ReservationVerifierDecision;
      try {
        reservation = (await input.verifyReservation?.(payload.executionId)) ?? 'unavailable';
      } catch {
        reservation = 'unavailable';
      }
      if (reservation !== 'allowed') {
        throw new SqlWorkerCommandError(
          reservation === 'denied' ? 'SQL_RESERVATION_NOT_OPEN' : 'SQL_RESERVATION_UNAVAILABLE'
        );
      }
      return input.mutation.preview({
        ...payload,
        actorUserId: command.actor.userId,
        actorSessionId: command.actor.sessionId
      });
    }
    if (command.kind === 'database.targets') {
      if (!input.explorer?.targets) {
        throw new SqlWorkerCommandError('DATABASE_EXPLORER_DISABLED');
      }
      parseExplorerPayload(databaseTargetsPayloadSchema, command.payload);
      return validateExplorerResult(
        databaseExplorerCommandSchemas['database.targets'].result,
        await input.explorer.targets()
      );
    }
    if (command.kind === 'database.schema') {
      if (!input.explorer || !input.explorer.enabled) {
        throw new SqlWorkerCommandError('DATABASE_EXPLORER_DISABLED');
      }
      const payload = parseExplorerPayload(databaseSchemaPayloadSchema, command.payload, true);
      return validateExplorerResult(
        databaseExplorerCommandSchemas['database.schema'].result,
        await input.explorer.schema(payload.targetId)
      );
    }
    if (command.kind === 'database.rows') {
      if (command.actor.role === 'ops_viewer') {
        throw new SqlWorkerCommandError('DATABASE_DATA_PERMISSION_DENIED');
      }
      if (!input.explorer || !input.explorer.enabled) {
        throw new SqlWorkerCommandError('DATABASE_EXPLORER_DISABLED');
      }
      const payload = parseExplorerPayload(
        databaseRowsPayloadSchema,
        command.payload,
        true
      ) as unknown as DatabaseRowsRequest;
      return validateExplorerResult(
        databaseExplorerCommandSchemas['database.rows'].result,
        await input.explorer.rows(payload, command.actor)
      );
    }
    if (command.kind === 'database.relatedRows') {
      if (command.actor.role === 'ops_viewer') {
        throw new SqlWorkerCommandError('DATABASE_DATA_PERMISSION_DENIED');
      }
      if (!input.explorer || !input.explorer.enabled) {
        throw new SqlWorkerCommandError('DATABASE_EXPLORER_DISABLED');
      }
      const payload = parseExplorerPayload(
        databaseRelatedRowsPayloadSchema,
        command.payload,
        true
      ) as unknown as DatabaseRelatedRowsRequest;
      return validateExplorerResult(
        databaseExplorerCommandSchemas['database.relatedRows'].result,
        await input.explorer.relatedRows(payload, command.actor)
      );
    }
    throw new SqlWorkerCommandError('WORKER_COMMAND_UNSUPPORTED');
  };
}
