import { createHash, randomUUID } from 'node:crypto';

import type {
  GrantView,
  StaffOpsContext
} from '../../../../../packages/contracts/src/platformOpsGrants.js';
import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';
import { createAuditEntryHashV2 } from '../../../../../packages/security/src/audit/hashChain.js';
import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';
import type { PlatformGrantService } from '../auth/platformGrantService.js';

export type PrivilegedAction =
  | 'totp_reset'
  | 'variables_reveal'
  | 'variables_apply'
  | 'database_pii'
  | 'sql_read_preview'
  | 'sql_write';

export type OperationOutcome = 'succeeded' | 'failed' | 'pending' | 'unknown';
type PrivilegedOperationState = 'requested' | 'succeeded' | 'failed' | 'unknown';
export type PrivilegedOperationPhase = 'admitted' | 'succeeded' | 'failed' | 'unknown';
export type OpsTransaction = Parameters<
  Parameters<TransactionalQueryDatabase['transaction']>[0]
>[0];

export type PrivilegedAuditEntry = {
  operationId: string;
  phase: PrivilegedOperationPhase;
  actor: OpsPrincipalRef | null;
  actorDisplay?: string;
  action: PrivilegedAction;
  safeTarget: string;
  subjectDigest: string;
  requestId: string;
  reasonCode?: string;
  resultCode?: string;
  occurredAt: Date;
};

export type AdmitPrivilegedOperationInput = {
  operationId: string;
  runId?: string;
  executionId?: string;
  actor: OpsPrincipalRef;
  actorDisplay?: string;
  action: PrivilegedAction;
  safeTarget: string;
  subjectDigest: string;
  requestId: string;
  reasonCode?: string;
  grant?: GrantView;
  grantContext?: StaffOpsContext;
};

export type OpsAuditListItem = {
  operationId: string;
  occurredAt: string;
  actorDisplay: string;
  action: PrivilegedAction;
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

export type PrivilegedOperationService = {
  appendPrivilegedAuditWithTransaction: (
    tx: OpsTransaction,
    input: PrivilegedAuditEntry
  ) => Promise<{ id: string; entryHash: string }>;
  admitPrivilegedOperation: (
    input: AdmitPrivilegedOperationInput
  ) => Promise<{ operationId: string; admittedAt: string }>;
  admitPrivilegedOperationWithinTransaction: (
    tx: OpsTransaction,
    input: AdmitPrivilegedOperationInput
  ) => Promise<{ operationId: string; admittedAt: string }>;
  completePrivilegedOperation: (input: {
    operationId: string;
    phase: Exclude<PrivilegedOperationPhase, 'admitted'>;
    resultCode: string;
    observedAt: Date;
  }) => Promise<void>;
  completePrivilegedOperationWithinTransaction: (
    tx: OpsTransaction,
    input: {
      operationId: string;
      phase: Exclude<PrivilegedOperationPhase, 'admitted'>;
      resultCode: string;
      observedAt: Date;
    }
  ) => Promise<void>;
  listOpsAudit: (input: OpsAuditListInput) => Promise<OpsAuditListPage>;
  reconcilePrivilegedOperations: (input: {
    limit: number;
    now: Date;
    lookupRun: (id: string) => Promise<OperationOutcome>;
    lookupExecution: (id: string) => Promise<OperationOutcome>;
  }) => Promise<{ resolved: number; unknown: number }>;
};

type OperationRow = {
  operationId: string;
  runId: string | null;
  executionId: string | null;
  actorKind: 'ops_user' | 'platform_staff';
  actorRef: string | null;
  actorSessionDigest: string | null;
  actorDisplay: string | null;
  action: PrivilegedAction;
  safeTarget: string | null;
  subjectDigest: string | null;
  requestId: string | null;
  reasonCode: string | null;
  state: PrivilegedOperationState;
  resultCode: string | null;
  admittedAt: Date | string;
  completedAt: Date | string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DIGEST = /^[a-f0-9]{64}$/u;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,79}$/u;
const SAFE_REFERENCE = /^[A-Za-z0-9._:/-]{1,256}$/u;
const SAFE_TARGET = /^[A-Za-z0-9._:/-]{1,160}$/u;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:/-]{1,128}$/u;
const AUDIT_LOCK_ID = 3_700_037;
const PRIVILEGED_ACTIONS = new Set<PrivilegedAction>([
  'totp_reset',
  'variables_reveal',
  'variables_apply',
  'database_pii',
  'sql_read_preview',
  'sql_write'
]);

const grantCapabilityByAction: Partial<
  Record<PrivilegedAction, GrantView['subject']['capability']>
> = {
  variables_reveal: 'variables_reveal',
  variables_apply: 'variables_apply',
  database_pii: 'database_pii',
  sql_read_preview: 'sql_read_preview',
  sql_write: 'sql_write'
};
const oneTimeGrantActions = new Set<PrivilegedAction>(['variables_apply', 'sql_write']);

function validText(value: string, pattern: RegExp, code: string): void {
  if (!pattern.test(value)) throw new Error(code);
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const point = character.codePointAt(0) ?? 0;
    return point < 32 || point === 127;
  });
}

function actorFields(actor: OpsPrincipalRef | null): {
  actorKind: 'ops_user' | 'platform_staff';
  actorRef: string | null;
  actorSessionDigest: string | null;
  auditActor: { kind: 'ops_user' | 'platform_staff'; id: string | null };
} {
  if (!actor) {
    return {
      actorKind: 'ops_user',
      actorRef: null,
      actorSessionDigest: null,
      auditActor: { kind: 'ops_user', id: null }
    };
  }
  const actorRef = actor.kind === 'platform_staff' ? actor.authUid : actor.userId;
  const sessionValue = actor.kind === 'platform_staff' ? actor.sessionRef : actor.sessionId;
  validText(actorRef, SAFE_REFERENCE, 'PRIVILEGED_ACTOR_INVALID');
  if (sessionValue.length < 1 || sessionValue.length > 512 || hasControlCharacters(sessionValue)) {
    throw new Error('PRIVILEGED_ACTOR_INVALID');
  }
  return {
    actorKind: actor.kind,
    actorRef,
    actorSessionDigest: createHash('sha256')
      .update(`${actor.kind}\n${sessionValue}`, 'utf8')
      .digest('hex'),
    auditActor: { kind: actor.kind, id: actorRef }
  };
}

function normalizeActorDisplay(value: string | undefined, actor: OpsPrincipalRef | null): string {
  const cleaned = [...(value ?? '')]
    .filter((character) => {
      const point = character.codePointAt(0) ?? 0;
      return point >= 32 && point !== 127;
    })
    .join('')
    .trim()
    .slice(0, 80);
  if (cleaned) return cleaned;
  if (!actor) return 'system';
  const identity = actor.kind === 'platform_staff' ? actor.authUid : actor.userId;
  return identity.slice(0, 12);
}

function validateAuditEntry(input: PrivilegedAuditEntry): void {
  if (!UUID.test(input.operationId)) throw new Error('PRIVILEGED_OPERATION_ID_INVALID');
  if (!DIGEST.test(input.subjectDigest)) throw new Error('PRIVILEGED_SUBJECT_DIGEST_INVALID');
  validText(input.safeTarget, SAFE_TARGET, 'PRIVILEGED_TARGET_INVALID');
  validText(input.requestId, SAFE_REQUEST_ID, 'PRIVILEGED_REQUEST_ID_INVALID');
  if (input.reasonCode !== undefined)
    validText(input.reasonCode, SAFE_CODE, 'PRIVILEGED_REASON_INVALID');
  if (input.resultCode !== undefined)
    validText(input.resultCode, SAFE_CODE, 'PRIVILEGED_RESULT_INVALID');
  if (!PRIVILEGED_ACTIONS.has(input.action)) throw new Error('PRIVILEGED_ACTION_INVALID');
  if (!Number.isFinite(input.occurredAt.getTime())) throw new Error('PRIVILEGED_TIME_INVALID');
  actorFields(input.actor);
}

function validateAdmission(input: AdmitPrivilegedOperationInput): void {
  if (!UUID.test(input.operationId)) throw new Error('PRIVILEGED_OPERATION_ID_INVALID');
  if (!DIGEST.test(input.subjectDigest)) throw new Error('PRIVILEGED_SUBJECT_DIGEST_INVALID');
  validText(input.safeTarget, SAFE_TARGET, 'PRIVILEGED_TARGET_INVALID');
  validText(input.requestId, SAFE_REQUEST_ID, 'PRIVILEGED_REQUEST_ID_INVALID');
  if (input.runId !== undefined)
    validText(input.runId, SAFE_REFERENCE, 'PRIVILEGED_RUN_ID_INVALID');
  if (input.executionId !== undefined)
    validText(input.executionId, SAFE_REFERENCE, 'PRIVILEGED_EXECUTION_ID_INVALID');
  if (input.reasonCode !== undefined)
    validText(input.reasonCode, SAFE_CODE, 'PRIVILEGED_REASON_INVALID');
  actorFields(input.actor);
  if (!PRIVILEGED_ACTIONS.has(input.action)) throw new Error('PRIVILEGED_ACTION_INVALID');
  const capability = grantCapabilityByAction[input.action];
  if (!capability) {
    if (input.grant || input.grantContext) throw new Error('PRIVILEGED_GRANT_UNEXPECTED');
    return;
  }
  const context = input.grantContext;
  const expectedReusable = !oneTimeGrantActions.has(input.action);
  if (!input.grant || !context) throw new Error('PRIVILEGED_GRANT_REQUIRED');
  if (
    !UUID.test(input.grant.grantId) ||
    input.grant.subject.capability !== capability ||
    input.grant.subject.targetKey !== input.safeTarget ||
    input.grant.subject.subjectDigest !== input.subjectDigest ||
    !DIGEST.test(input.grant.subject.subjectDigest) ||
    input.grant.reusable !== expectedReusable ||
    input.actor.kind !== 'platform_staff' ||
    context.principal.authUid !== input.actor.authUid ||
    context.principal.sessionRef !== input.actor.sessionRef ||
    context.requestId !== input.requestId
  ) {
    throw new Error('PRIVILEGED_GRANT_SUBJECT_MISMATCH');
  }
}

export function sixMonthsUtcBefore(value: Date): Date {
  if (!Number.isFinite(value.getTime())) throw new Error('PRIVILEGED_TIME_INVALID');
  const result = new Date(value);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() - 6);
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)
  ).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

export function appendPrivilegedAuditWithTransaction(
  tx: OpsTransaction,
  input: PrivilegedAuditEntry,
  issueId: () => string = randomUUID,
  actorSessionDigestOverride?: string | null
): Promise<{ id: string; entryHash: string }> {
  validateAuditEntry(input);
  const actor = actorFields(input.actor);
  if (
    actorSessionDigestOverride !== undefined &&
    actorSessionDigestOverride !== null &&
    !DIGEST.test(actorSessionDigestOverride)
  ) {
    throw new Error('PRIVILEGED_ACTOR_SESSION_DIGEST_INVALID');
  }
  const actorSessionDigest =
    actorSessionDigestOverride === undefined
      ? actor.actorSessionDigest
      : actorSessionDigestOverride;
  const id = issueId();
  if (!UUID.test(id)) throw new Error('PRIVILEGED_AUDIT_ID_INVALID');
  const occurredAt = input.occurredAt.toISOString();
  const actorDisplay = normalizeActorDisplay(input.actorDisplay, input.actor);
  return (async () => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_LOCK_ID]);
    const latest = await tx.query<{ entryHash: string }>(
      `SELECT entry_hash AS "entryHash" FROM ops_privileged_audit_entries
       ORDER BY audit_sequence DESC LIMIT 1 FOR UPDATE`
    );
    const anchor = latest.rows[0]
      ? null
      : await tx.query<{ entryHash: string }>(
          `SELECT boundary_hash AS "entryHash" FROM ops_privileged_audit_anchor
           WHERE singleton = true FOR UPDATE`
        );
    const previousHash = latest.rows[0]?.entryHash ?? anchor?.rows[0]?.entryHash ?? null;
    const payload = {
      id,
      operationId: input.operationId,
      phase: input.phase,
      occurredAt,
      actorDisplay,
      actorSessionDigest,
      action: input.action,
      safeTarget: input.safeTarget,
      subjectDigest: input.subjectDigest,
      requestId: input.requestId,
      reasonCode: input.reasonCode ?? null,
      resultCode: input.resultCode ?? null
    };
    const entryHash = createAuditEntryHashV2({ previousHash, payload, actor: actor.auditActor });
    await tx.query(
      `INSERT INTO ops_privileged_audit_entries (
         id, operation_id, phase, occurred_at, actor_kind, actor_ref, actor_session_digest,
         actor_display, action, safe_target, subject_digest, request_id, reason_code,
         result_code, payload, previous_hash, entry_hash
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17)`,
      [
        id,
        input.operationId,
        input.phase,
        occurredAt,
        actor.actorKind,
        actor.actorRef,
        actorSessionDigest,
        actorDisplay,
        input.action,
        input.safeTarget,
        input.subjectDigest,
        input.requestId,
        input.reasonCode ?? null,
        input.resultCode ?? null,
        JSON.stringify(payload),
        previousHash,
        entryHash
      ]
    );
    return { id, entryHash };
  })();
}

function validateRunOutcome(value: unknown): OperationOutcome {
  if (value === 'succeeded' || value === 'failed' || value === 'pending' || value === 'unknown')
    return value;
  return 'unknown';
}

type PrivilegedAuditCursor = { admittedAt: string; operationId: string };

const AUDIT_CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}\+00$/u;

function invalidPrivilegedAuditCursor(): Error & { code: string } {
  return Object.assign(new Error('PRIVILEGED_AUDIT_CURSOR_INVALID'), {
    code: 'PRIVILEGED_AUDIT_CURSOR_INVALID'
  });
}

function parsePrivilegedAuditCursor(value: string | undefined): PrivilegedAuditCursor | undefined {
  if (value === undefined) return undefined;
  try {
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.toString('base64url') !== value) throw invalidPrivilegedAuditCursor();
    const text = decoded.toString('utf8');
    const separator = text.lastIndexOf('|');
    if (separator < 1) throw invalidPrivilegedAuditCursor();
    const admittedAt = text.slice(0, separator);
    const operationId = text.slice(separator + 1);
    if (
      !AUDIT_CURSOR_TIMESTAMP.test(admittedAt) ||
      !Number.isFinite(Date.parse(admittedAt)) ||
      !UUID.test(operationId)
    ) {
      throw invalidPrivilegedAuditCursor();
    }
    return { admittedAt, operationId };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) throw error;
    throw invalidPrivilegedAuditCursor();
  }
}

type PrivilegedAuditProjectionRow = {
  operationId: string;
  admittedAt: Date | string;
  cursorAt: string;
  actorKind: 'ops_user' | 'platform_staff';
  actorRef: string | null;
  actorDisplay: string | null;
  action: PrivilegedAction;
  safeTarget: string | null;
  status: 'requested' | 'succeeded' | 'failed' | 'unknown';
  outboxState: 'pending' | 'sealed' | 'deferred' | 'expired' | null;
  deliveryCount: number | string | null;
  sentCount: number | string | null;
  hasAmbiguous: boolean | null;
  hasPending: boolean | null;
};

function projectNotificationState(row: PrivilegedAuditProjectionRow): OpsAuditListItem['notification'] {
  if (row.hasAmbiguous) return 'ambiguous';
  if (row.outboxState === 'pending' || row.outboxState === 'deferred' || row.hasPending) {
    return 'pending';
  }
  const deliveryCount = Number(row.deliveryCount ?? 0);
  const sentCount = Number(row.sentCount ?? 0);
  if (row.outboxState === 'sealed' && deliveryCount > 0 && sentCount === deliveryCount) {
    return 'sent';
  }
  return 'unavailable';
}

function encodePrivilegedAuditCursor(row: PrivilegedAuditProjectionRow): string {
  return Buffer.from(`${row.cursorAt}|${row.operationId}`, 'utf8').toString('base64url');
}

export function createPrivilegedOperationService(input: {
  database: TransactionalQueryDatabase;
  platformGrants?: Pick<PlatformGrantService, 'authorizePlatformGrant' | 'consumePlatformGrant'>;
  now?: () => Date;
  issueId?: () => string;
}): PrivilegedOperationService {
  const now = input.now ?? (() => new Date());
  const issueId = input.issueId ?? randomUUID;
  const append = (
    tx: OpsTransaction,
    entry: PrivilegedAuditEntry,
    actorSessionDigestOverride?: string | null
  ) => appendPrivilegedAuditWithTransaction(tx, entry, issueId, actorSessionDigestOverride);

  async function enqueueAuditEvent(
    tx: OpsTransaction,
    entry: PrivilegedAuditEntry,
    actorSessionDigestOverride?: string | null
  ): Promise<void> {
    const audit = await append(tx, entry, actorSessionDigestOverride);
    const occurredAt = entry.occurredAt.toISOString();
    await tx.query(
      `INSERT INTO ops_privileged_outbox (
         event_id, operation_id, phase, state, requested_at, next_attempt_at
       ) VALUES ($1, $2, $3, 'pending', $4, $4)`,
      [audit.id, entry.operationId, entry.phase, occurredAt]
    );
  }

  async function admitWithinTransaction(
    tx: OpsTransaction,
    operation: AdmitPrivilegedOperationInput
  ): Promise<{ operationId: string; admittedAt: string }> {
    validateAdmission(operation);
    const actor = actorFields(operation.actor);
    const actorDisplay = normalizeActorDisplay(operation.actorDisplay, operation.actor);
    const admittedAt = now();
    if (!Number.isFinite(admittedAt.getTime())) throw new Error('PRIVILEGED_TIME_INVALID');
    const existing = await tx.query<
      Pick<
        OperationRow,
        | 'operationId'
        | 'runId'
        | 'executionId'
        | 'actorKind'
        | 'actorRef'
        | 'actorSessionDigest'
        | 'actorDisplay'
        | 'action'
        | 'safeTarget'
        | 'subjectDigest'
        | 'requestId'
        | 'reasonCode'
        | 'state'
        | 'admittedAt'
      >
    >(
      `SELECT operation_id AS "operationId", run_id AS "runId", execution_id AS "executionId",
              actor_kind AS "actorKind", actor_ref AS "actorRef",
              actor_session_digest AS "actorSessionDigest", actor_display AS "actorDisplay",
              action, safe_target AS "safeTarget", subject_digest AS "subjectDigest",
              request_id AS "requestId", reason_code AS "reasonCode", state,
              admitted_at AS "admittedAt"
       FROM ops_privileged_operations WHERE operation_id = $1 FOR UPDATE`,
      [operation.operationId]
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (
        row.runId !== (operation.runId ?? null) ||
        row.executionId !== (operation.executionId ?? null) ||
        row.actorKind !== actor.actorKind ||
        row.actorRef !== actor.actorRef ||
        row.actorSessionDigest !== actor.actorSessionDigest ||
        row.actorDisplay !== actorDisplay ||
        row.action !== operation.action ||
        row.safeTarget !== operation.safeTarget ||
        row.subjectDigest !== operation.subjectDigest ||
        row.requestId !== operation.requestId ||
        row.reasonCode !== (operation.reasonCode ?? null)
      ) {
        throw new Error('PRIVILEGED_OPERATION_ID_CONFLICT');
      }
      if (row.state !== 'requested') throw new Error('PRIVILEGED_OPERATION_ALREADY_COMPLETED');
      const existingAt = new Date(row.admittedAt).toISOString();
      return { operationId: operation.operationId, admittedAt: existingAt };
    }
    const capability = grantCapabilityByAction[operation.action];
    if (capability) {
      if (!input.platformGrants || !operation.grant || !operation.grantContext) {
        throw new Error('PRIVILEGED_GRANT_SERVICE_UNAVAILABLE');
      }
      const authorization = {
        ctx: operation.grantContext,
        grantId: operation.grant.grantId,
        subject: operation.grant.subject,
        now: admittedAt,
        transaction: tx
      };
      if (oneTimeGrantActions.has(operation.action)) {
        await input.platformGrants.consumePlatformGrant(authorization);
      } else {
        await input.platformGrants.authorizePlatformGrant(authorization);
      }
    }
    await tx.query(
      `INSERT INTO ops_privileged_operations (
         operation_id, run_id, execution_id, actor_kind, actor_ref, actor_session_digest,
         actor_display, action, safe_target, subject_digest, request_id, reason_code,
         state, admitted_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'requested', $13)`,
      [
        operation.operationId,
        operation.runId ?? null,
        operation.executionId ?? null,
        actor.actorKind,
        actor.actorRef,
        actor.actorSessionDigest,
        actorDisplay,
        operation.action,
        operation.safeTarget,
        operation.subjectDigest,
        operation.requestId,
        operation.reasonCode ?? null,
        admittedAt.toISOString()
      ]
    );
    await enqueueAuditEvent(tx, {
      operationId: operation.operationId,
      phase: 'admitted',
      actor: operation.actor,
      actorDisplay,
      action: operation.action,
      safeTarget: operation.safeTarget,
      subjectDigest: operation.subjectDigest,
      requestId: operation.requestId,
      ...(operation.reasonCode ? { reasonCode: operation.reasonCode } : {}),
      occurredAt: admittedAt
    });
    return { operationId: operation.operationId, admittedAt: admittedAt.toISOString() };
  }

  async function completeWithinTransaction(
    tx: OpsTransaction,
    completion: {
      operationId: string;
      phase: Exclude<PrivilegedOperationPhase, 'admitted'>;
      resultCode: string;
      observedAt: Date;
    }
  ): Promise<void> {
    if (!UUID.test(completion.operationId)) throw new Error('PRIVILEGED_OPERATION_ID_INVALID');
    validText(completion.resultCode, SAFE_CODE, 'PRIVILEGED_RESULT_INVALID');
    if (!Number.isFinite(completion.observedAt.getTime()))
      throw new Error('PRIVILEGED_TIME_INVALID');
    const { rows } = await tx.query<OperationRow>(
      `SELECT operation_id AS "operationId", run_id AS "runId", execution_id AS "executionId",
              actor_kind AS "actorKind", actor_ref AS "actorRef",
              actor_session_digest AS "actorSessionDigest", actor_display AS "actorDisplay",
              action, safe_target AS "safeTarget", subject_digest AS "subjectDigest",
              request_id AS "requestId", reason_code AS "reasonCode", state, result_code AS "resultCode",
              admitted_at AS "admittedAt", completed_at AS "completedAt"
       FROM ops_privileged_operations WHERE operation_id = $1 FOR UPDATE`,
      [completion.operationId]
    );
    const operation = rows[0];
    if (!operation) throw new Error('PRIVILEGED_OPERATION_NOT_FOUND');
    if (operation.state !== 'requested') {
      if (operation.state === completion.phase && operation.resultCode === completion.resultCode)
        return;
      throw new Error('PRIVILEGED_OPERATION_ALREADY_COMPLETED');
    }
    const actor =
      operation.actorRef && operation.actorSessionDigest
        ? operation.actorKind === 'platform_staff'
          ? {
              kind: 'platform_staff' as const,
              authUid: operation.actorRef,
              sessionRef: operation.actorSessionDigest
            }
          : {
              kind: 'ops_user' as const,
              userId: operation.actorRef,
              sessionId: operation.actorSessionDigest
            }
        : null;
    const actorDisplay = operation.actorDisplay ?? 'system';
    const safeTarget = operation.safeTarget ?? 'retention-expired';
    const subjectDigest =
      operation.subjectDigest ??
      createHash('sha256').update(operation.operationId, 'utf8').digest('hex');
    const requestId = operation.requestId ?? 'retention-expired';
    await enqueueAuditEvent(
      tx,
      {
        operationId: operation.operationId,
        phase: completion.phase,
        actor,
        actorDisplay,
        action: operation.action,
        safeTarget,
        subjectDigest,
        requestId,
        ...(operation.reasonCode ? { reasonCode: operation.reasonCode } : {}),
        resultCode: completion.resultCode,
        occurredAt: completion.observedAt
      },
      operation.actorSessionDigest
    );
    await tx.query(
      `UPDATE ops_privileged_operations
       SET state = $2, result_code = $3, completed_at = $4
       WHERE operation_id = $1 AND state = 'requested'`,
      [
        operation.operationId,
        completion.phase,
        completion.resultCode,
        completion.observedAt.toISOString()
      ]
    );
  }

  async function listOpsAudit(query: OpsAuditListInput): Promise<OpsAuditListPage> {
    const currentTime = now();
    if (!Number.isFinite(currentTime.getTime())) throw new Error('PRIVILEGED_TIME_INVALID');
    const cutoff = sixMonthsUtcBefore(currentTime);
    const requestedFrom = query.from ? new Date(query.from) : cutoff;
    const requestedTo = query.to ? new Date(query.to) : currentTime;
    if (!Number.isFinite(requestedFrom.getTime()) || !Number.isFinite(requestedTo.getTime())) {
      throw new Error('PRIVILEGED_AUDIT_RANGE_INVALID');
    }
    const from = requestedFrom < cutoff ? cutoff : requestedFrom;
    const to = requestedTo > currentTime ? currentTime : requestedTo;
    if (from > to) throw new Error('PRIVILEGED_AUDIT_RANGE_INVALID');
    const limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('PRIVILEGED_AUDIT_LIMIT_INVALID');
    }
    const cursor = parsePrivilegedAuditCursor(query.after);
    const { rows } = await input.database.query<PrivilegedAuditProjectionRow>(
      `SELECT operation.operation_id AS "operationId", operation.admitted_at AS "admittedAt",
              to_char(operation.admitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'
                AS "cursorAt",
              operation.actor_kind AS "actorKind", operation.actor_ref AS "actorRef",
              operation.actor_display AS "actorDisplay", operation.action,
              operation.safe_target AS "safeTarget", operation.state AS status,
              receipt.outbox_state AS "outboxState",
              COALESCE(receipt.delivery_count, 0)::INTEGER AS "deliveryCount",
              COALESCE(receipt.sent_count, 0)::INTEGER AS "sentCount",
              COALESCE(receipt.has_ambiguous, false) AS "hasAmbiguous",
              COALESCE(receipt.has_pending, false) AS "hasPending"
         FROM ops_privileged_operations AS operation
         LEFT JOIN LATERAL (
           SELECT latest.outbox_state,
                  COUNT(delivery.id)::INTEGER AS delivery_count,
                  (COUNT(delivery.id) FILTER (WHERE delivery.dispatch_state = 'sent'))::INTEGER AS sent_count,
                  COALESCE(BOOL_OR(delivery.dispatch_state IN ('ambiguous', 'in_flight')), false) AS has_ambiguous,
                  COALESCE(BOOL_OR(delivery.dispatch_state IN
                    ('pending', 'retryable', 'claimed', 'authorizing')), false) AS has_pending
             FROM (
               SELECT audit.id, outbox.state AS outbox_state
                 FROM ops_privileged_audit_entries AS audit
                 LEFT JOIN ops_privileged_outbox AS outbox ON outbox.event_id = audit.id
                WHERE audit.operation_id = operation.operation_id
                ORDER BY audit.audit_sequence DESC
                LIMIT 1
             ) AS latest
             LEFT JOIN alert_deliveries AS delivery
               ON delivery.privileged_event_id = latest.id
            GROUP BY latest.outbox_state
         ) AS receipt ON true
        WHERE operation.admitted_at >= $1::timestamptz
          AND operation.admitted_at <= $2::timestamptz
          AND ($3::text IS NULL OR operation.action = $3)
          AND ($4::timestamptz IS NULL OR
               (operation.admitted_at, operation.operation_id) < ($4::timestamptz, $5::uuid))
        ORDER BY operation.admitted_at DESC, operation.operation_id DESC
        LIMIT $6`,
      [
        from.toISOString(),
        to.toISOString(),
        query.action ?? null,
        cursor?.admittedAt ?? null,
        cursor?.operationId ?? null,
        limit + 1
      ]
    );
    const hasNextPage = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const items = pageRows.map((row): OpsAuditListItem => {
      const occurredAt = new Date(row.admittedAt);
      if (!Number.isFinite(occurredAt.getTime())) throw new Error('PRIVILEGED_AUDIT_ROW_INVALID');
      return {
        operationId: row.operationId,
        occurredAt: occurredAt.toISOString(),
        actorDisplay: row.actorDisplay || (row.actorRef ? row.actorRef.slice(0, 8) : 'Unknown actor'),
        action: row.action,
        safeTarget: row.safeTarget || 'unknown',
        status: row.status,
        notification: projectNotificationState(row)
      };
    });
    const lastRow = pageRows.at(-1);
    return {
      items,
      nextCursor: hasNextPage && lastRow ? encodePrivilegedAuditCursor(lastRow) : null
    };
  }

  return {
    appendPrivilegedAuditWithTransaction: append,
    admitPrivilegedOperation: (operation) =>
      input.database.transaction((tx) => admitWithinTransaction(tx, operation)),
    admitPrivilegedOperationWithinTransaction: admitWithinTransaction,
    completePrivilegedOperation: (completion) =>
      input.database.transaction((tx) => completeWithinTransaction(tx, completion)),
    completePrivilegedOperationWithinTransaction: completeWithinTransaction,
    listOpsAudit,
    async reconcilePrivilegedOperations(reconciliation) {
      if (
        !Number.isSafeInteger(reconciliation.limit) ||
        reconciliation.limit < 1 ||
        reconciliation.limit > 100
      ) {
        throw new Error('PRIVILEGED_RECONCILE_LIMIT_INVALID');
      }
      if (!Number.isFinite(reconciliation.now.getTime()))
        throw new Error('PRIVILEGED_TIME_INVALID');
      const { rows } = await input.database.query<
        Pick<OperationRow, 'operationId' | 'runId' | 'executionId' | 'action'>
      >(
        `SELECT operation_id AS "operationId", run_id AS "runId", execution_id AS "executionId", action
         FROM ops_privileged_operations
         WHERE state = 'requested'
           AND (run_id IS NOT NULL OR execution_id IS NOT NULL OR action = 'totp_reset')
         ORDER BY admitted_at, operation_id LIMIT $1`,
        [reconciliation.limit]
      );
      let resolved = 0;
      let unknown = 0;
      for (const row of rows) {
        let outcome: OperationOutcome;
        try {
          if (row.action === 'totp_reset') {
            const factor = await input.database.query<{
              state: 'pending' | 'active' | 'revoked';
              expiresAt: Date | string | null;
            }>(
              `SELECT state, expires_at AS "expiresAt" FROM ops_platform_totp_factors
               WHERE factor_id = $1`,
              [row.operationId]
            );
            const factorRow = factor.rows[0];
            if (!factorRow) outcome = 'unknown';
            else if (factorRow.state === 'active') outcome = 'succeeded';
            else if (
              factorRow.state === 'pending' &&
              factorRow.expiresAt !== null &&
              new Date(factorRow.expiresAt).getTime() > reconciliation.now.getTime()
            )
              outcome = 'pending';
            else outcome = 'failed';
          } else {
            outcome = row.runId
              ? validateRunOutcome(await reconciliation.lookupRun(row.runId))
              : validateRunOutcome(await reconciliation.lookupExecution(row.executionId!));
          }
        } catch {
          outcome = 'unknown';
        }
        if (outcome === 'pending') continue;
        const phase = outcome === 'succeeded' || outcome === 'failed' ? outcome : 'unknown';
        await input.database.transaction((tx) =>
          completeWithinTransaction(tx, {
            operationId: row.operationId,
            phase,
            resultCode: `RECONCILED_${phase.toUpperCase()}`,
            observedAt: reconciliation.now
          })
        );
        if (phase === 'unknown') unknown += 1;
        else resolved += 1;
      }
      return { resolved, unknown };
    }
  };
}
