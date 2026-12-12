import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  databaseExplorerCommandSchemas,
  platformSqlReadPayloadSchema
} from '../../../../packages/contracts/src/databaseExplorerSchemas.js';
import type { WorkerCommand } from '../../../../packages/contracts/src/workerProtocol.js';

type UnsignedWorkerCommand = Omit<Extract<WorkerCommand, { protocolVersion: 1 }>, 'signature'> | Omit<Extract<WorkerCommand, { protocolVersion: 2 }>, 'signature'>;

function payload(command: UnsignedWorkerCommand): string {
  return JSON.stringify(command);
}
export function signWorkerCommand(
  command: UnsignedWorkerCommand,
  secret: string
): string {
  return createHmac('sha256', secret).update(payload(command), 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** Reject malformed or extra protocol fields before any actor or payload is trusted. */
export function parseWorkerCommand(value: unknown): WorkerCommand | null {
  if (!isRecord(value)) return null;
  const keys = ['protocolVersion', 'commandId', 'issuedAt', 'nonce', 'actor', 'kind', 'payload', 'signature'];
  if (Object.keys(value).length !== keys.length || keys.some((key) => !(key in value))) return null;
  if (
    typeof value.commandId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.commandId) ||
    typeof value.issuedAt !== 'string' ||
    typeof value.nonce !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.nonce) ||
    typeof value.signature !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.signature) ||
    !isRecord(value.actor)
  ) return null;

  if (value.protocolVersion === 1) {
    const actor = value.actor;
    if (
      Object.keys(actor).some((key) => !['userId', 'sessionId', 'role'].includes(key)) ||
      Object.keys(actor).length !== 3 ||
      typeof actor.userId !== 'string' ||
      typeof actor.sessionId !== 'string' ||
      !['ops_viewer', 'ops_maintainer', 'ops_owner'].includes(String(actor.role)) ||
      ![
        'schema.read', 'sql.classify', 'sql.classifyMutation', 'sql.previewRead',
        'sql.previewMutation', 'sql.cancel', 'database.targets', 'database.schema',
        'database.rows', 'database.relatedRows'
      ].includes(String(value.kind))
    ) return null;
    return value as unknown as WorkerCommand;
  }

  if (value.protocolVersion !== 2) return null;
  const actor = value.actor;
  if (
    actor.kind !== 'platform_staff' ||
    Object.keys(actor).some((key) => !['kind', 'authUid', 'sessionRef', 'capability', 'targetId'].includes(key)) ||
    (actor.targetId !== undefined && actor.targetId !== 'edutrack_production' && actor.targetId !== 'ops') ||
    typeof actor.authUid !== 'string' || !/^[A-Za-z0-9:_-]{1,256}$/u.test(actor.authUid) ||
    typeof actor.sessionRef !== 'string' || !/^[a-f0-9]{64}$/u.test(actor.sessionRef) ||
    !['database_read', 'database_pii', 'sql_read_preview'].includes(String(actor.capability))
  ) return null;

  const kind = String(value.kind);
  const payloadSchema = kind === 'database.targets'
    ? databaseExplorerCommandSchemas['database.targets'].payload
    : kind === 'database.schema'
      ? databaseExplorerCommandSchemas['database.schema'].payload
      : kind === 'database.rows'
        ? databaseExplorerCommandSchemas['database.rows'].payload
        : kind === 'database.relatedRows'
          ? databaseExplorerCommandSchemas['database.relatedRows'].payload
          : kind === 'sql.previewRead'
            ? platformSqlReadPayloadSchema
            : null;
  if (!payloadSchema || !payloadSchema.safeParse(value.payload).success) return null;

  const parsedPayload = value.payload as Record<string, unknown>;
  const targetId = parsedPayload.targetId;
  if (kind === 'database.targets') {
    if (actor.capability !== 'database_read' || actor.targetId !== undefined) return null;
  } else {
    if (targetId !== actor.targetId) return null;
    if (kind === 'sql.previewRead') {
      if (actor.capability !== 'sql_read_preview') return null;
    } else if (kind === 'database.rows' && parsedPayload.piiMode === 'revealed') {
      if (actor.capability !== 'database_pii') return null;
    } else if (kind === 'database.relatedRows' && parsedPayload.piiMode === 'revealed') {
      if (actor.capability !== 'database_pii') return null;
    } else if (actor.capability !== 'database_read' && actor.capability !== 'database_pii') {
      return null;
    }
  }
  return value as unknown as WorkerCommand;
}
export async function authenticateWorkerCommand(input: {
  command: WorkerCommand;
  secret: string;
  consumeNonce: (nonce: string) => Promise<boolean>;
  now?: Date;
}): Promise<boolean> {
  if (input.command.protocolVersion === 2) {
    if (input.command.actor.kind !== 'platform_staff') return false;
  }
  const isSchemaRead =
    input.command.kind === 'schema.read' ||
    input.command.kind === 'database.targets' ||
    input.command.kind === 'database.schema';
  const isMaintainer = input.command.protocolVersion === 1 &&
    (input.command.actor.role === 'ops_maintainer' || input.command.actor.role === 'ops_owner');
  if (input.command.protocolVersion === 1 && !isSchemaRead && !isMaintainer) return false;
  const { signature, ...unsigned } = input.command;
  const expected = Buffer.from(signWorkerCommand(unsigned, input.secret), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  const issuedAt = Date.parse(input.command.issuedAt);
  const now = (input.now ?? new Date()).getTime();
  if (
    !Number.isFinite(issuedAt) ||
    Math.abs(now - issuedAt) > 60_000 ||
    expected.length !== actual.length ||
    !timingSafeEqual(expected, actual)
  )
    return false;
  return input.consumeNonce(input.command.nonce);
}
