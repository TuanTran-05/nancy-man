import { createHash, randomUUID } from 'node:crypto';

import type { SafeAlert } from '../channels/safeAlert.js';
import type {
  CurrentAdminRecipients,
  OpsAlertRecipientIdentity,
  OpsAlertRecipientVerifier
} from './opsAlertRecipientVerifier.js';

export type SenderLease = {
  owner: string;
  token: string;
  generation: number;
};

export type PendingAlertTransition = {
  id: string;
  transitionId: string;
  issueId: string;
  alertRuleId: string;
  kind: 'new' | 'digest' | 'reminder' | 'escalation' | 'resolved' | 'regressed';
  requestedAt: Date;
  message: SafeAlert;
};

export type PendingAlertDelivery = {
  id: string;
  principalNs: 'platform_staff';
  principalId: string;
  linkGeneration: number;
  channel: 'zalo';
  message: SafeAlert;
};

export type AlertDeliveryStore = {
  acquireLease(input: { owner: string; now: Date; leaseUntil: Date }): Promise<SenderLease | null>;
  claimTransitions(input: {
    lease: SenderLease;
    now: Date;
    limit: number;
  }): Promise<PendingAlertTransition[]>;
  deferTransition(input: {
    id: string;
    lease: SenderLease;
    reasonCode: string;
    deferredAt: Date;
    retryAt: Date;
  }): Promise<void>;
  sealRecipients(input: {
    transition: PendingAlertTransition;
    recipients: readonly OpsAlertRecipientIdentity[];
    lease: SenderLease;
    snapshotAt: Date;
  }): Promise<void>;
  claimDue(input: {
    lease: SenderLease;
    now: Date;
    limit: number;
  }): Promise<PendingAlertDelivery[]>;
  beginAttempt(input: { id: string; lease: SenderLease; attemptedAt: Date }): Promise<boolean>;
  markProviderReady(input: {
    id: string;
    lease: SenderLease;
    authorizedAt: Date;
  }): Promise<boolean>;
  markSent(input: {
    id: string;
    lease: SenderLease;
    receiptId?: string;
    sentAt: Date;
  }): Promise<boolean>;
  markAmbiguous(input: { id: string; lease: SenderLease; failedAt: Date }): Promise<boolean>;
  retryKnownNotDelivered(input: {
    id: string;
    lease: SenderLease;
    failedAt: Date;
    nextAttemptAt: Date;
  }): Promise<boolean>;
  deferAttempt(input: {
    id: string;
    lease: SenderLease;
    deferredAt: Date;
    retryAt: Date;
    reasonCode: string;
  }): Promise<boolean>;
  quarantine(input: {
    id: string;
    lease: SenderLease;
    reason: 'recipient_revoked' | 'recipient_unavailable';
    quarantinedAt: Date;
  }): Promise<boolean>;
  releaseLease(input: { lease: SenderLease; releasedAt: Date }): Promise<void>;
};

export class KnownNotDeliveredError extends Error {
  constructor(
    message: string,
    public readonly retryAfterMilliseconds: number
  ) {
    super(message);
    this.name = 'KnownNotDeliveredError';
  }
}

type Query = <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;

type QueryDatabase = {
  query: Query;
  transaction: <T>(operation: (database: { query: Query }) => Promise<T>) => Promise<T>;
};

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return objectValue(JSON.parse(value) as unknown);
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function alertFromMetadata(value: unknown): SafeAlert {
  const raw = objectValue(objectValue(value).alert);
  const severity = raw.severity;
  if (severity !== 'critical' && severity !== 'high' && severity !== 'medium' && severity !== 'low')
    throw new Error('OPS_ALERT_PAYLOAD_INVALID');
  const firstSeenAt = new Date(String(raw.firstSeenAt));
  const lastSeenAt = new Date(String(raw.lastSeenAt));
  if (!Number.isFinite(firstSeenAt.getTime()) || !Number.isFinite(lastSeenAt.getTime()))
    throw new Error('OPS_ALERT_PAYLOAD_INVALID');
  return {
    severity,
    issueId: String(raw.issueId),
    title: String(raw.title),
    service: String(raw.service),
    release: String(raw.release),
    occurrenceCount:
      typeof raw.occurrenceCount === 'number' && Number.isSafeInteger(raw.occurrenceCount)
        ? raw.occurrenceCount
        : 0,
    firstSeenAt,
    lastSeenAt,
    issueUrl: String(raw.issueUrl)
  };
}

function principalIdentityValid(value: OpsAlertRecipientIdentity): boolean {
  return (
    value.principalNs === 'platform_staff' &&
    value.principalId.length > 0 &&
    value.principalId === value.principalId.trim() &&
    value.principalId.length <= 256 &&
    Number.isSafeInteger(value.linkGeneration) &&
    value.linkGeneration > 0
  );
}

function identitySetIsComplete(
  result: CurrentAdminRecipients
): result is Extract<CurrentAdminRecipients, { status: 'available' }> {
  if (result.status !== 'available') return false;
  const identities = new Set<string>();
  for (const identity of result.recipients) {
    if (!principalIdentityValid(identity)) return false;
    const key = `${identity.principalNs}\u0000${identity.principalId}\u0000${identity.linkGeneration}`;
    if (identities.has(key)) return false;
    identities.add(key);
  }
  return true;
}

/** PostgreSQL lease/CAS adapter. Recipient references never enter PostgreSQL. */
export function createPostgresAlertDeliveryStore(database: QueryDatabase): AlertDeliveryStore {
  return {
    async acquireLease({ owner, now, leaseUntil }) {
      const token = randomUUID();
      const result = await database.query<{
        owner: string;
        token: string;
        generation: number | string;
      }>(
        `
          INSERT INTO alert_sender_lease AS current (
            singleton, owner, generation, lease_token, lease_until, changed_at
          ) VALUES (true, $1, 1, $2::uuid, $3, $4)
          ON CONFLICT (singleton) DO UPDATE SET
            owner = EXCLUDED.owner,
            generation = current.generation + CASE WHEN current.owner = EXCLUDED.owner THEN 0 ELSE 1 END,
            lease_token = EXCLUDED.lease_token,
            lease_until = EXCLUDED.lease_until,
            changed_at = EXCLUDED.changed_at
          WHERE current.lease_until IS NULL OR current.lease_until <= $4
          RETURNING owner, lease_token::text AS token, generation
        `,
        [owner, token, leaseUntil, now]
      );
      const row = result.rows[0];
      if (!row) return null;
      const lease = { owner: row.owner, token: row.token, generation: Number(row.generation) };
      await database.query(
        `
          UPDATE alert_deliveries
          SET dispatch_state = CASE
                WHEN dispatch_state = 'in_flight' THEN 'ambiguous'
                WHEN dispatch_state = 'authorizing' THEN 'retryable'
                ELSE 'pending'
              END,
              failed_at = CASE WHEN dispatch_state = 'in_flight' THEN $2 ELSE failed_at END,
              failure_code = CASE
                WHEN dispatch_state = 'in_flight' THEN 'SENDER_LEASE_EXPIRED'
                WHEN dispatch_state = 'authorizing' THEN 'VERIFIER_ATTEMPT_INTERRUPTED'
                ELSE failure_code
              END,
              requested_at = CASE WHEN dispatch_state = 'authorizing' THEN $2 ELSE requested_at END,
              dispatch_lease_token = NULL,
              dispatch_lease_generation = NULL
          WHERE dispatch_state IN ('claimed', 'authorizing', 'in_flight')
            AND dispatch_lease_token IS DISTINCT FROM $1::uuid
        `,
        [lease.token, now]
      );
      await database.query(
        `UPDATE alert_dispatch_transitions SET dispatch_state = 'pending', dispatch_lease_token = NULL,
           dispatch_lease_generation = NULL
         WHERE dispatch_state = 'claimed' AND dispatch_lease_token IS DISTINCT FROM $1::uuid`,
        [lease.token]
      );
      return lease;
    },

    async claimTransitions({ lease, now, limit }) {
      const result = await database.query<{
        id: string;
        transition_id: string;
        issue_id: string;
        alert_rule_id: string;
        delivery_kind: PendingAlertTransition['kind'];
        requested_at: Date;
        metadata: unknown;
      }>(
        `
          WITH due AS (
            SELECT id FROM alert_dispatch_transitions
            WHERE dispatch_state IN ('pending', 'deferred') AND requested_at <= $1
              AND reconcile_attempt_count < 5
            ORDER BY requested_at, id
            LIMIT $2 FOR UPDATE SKIP LOCKED
          )
          UPDATE alert_dispatch_transitions AS transition
          SET dispatch_state = 'claimed', dispatch_lease_generation = $3,
              dispatch_lease_token = $4::uuid
          FROM due
          WHERE transition.id = due.id
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease WHERE lease.singleton = true
                AND lease.owner = $5 AND lease.generation = $3 AND lease.lease_token = $4::uuid
                AND lease.lease_until > $1
            )
          RETURNING transition.id, transition.transition_id, transition.issue_id,
                    transition.alert_rule_id, transition.delivery_kind, transition.requested_at,
                    transition.metadata
        `,
        [now, limit, lease.generation, lease.token, lease.owner]
      );
      return result.rows.map((row) => ({
        id: row.id,
        transitionId: row.transition_id,
        issueId: row.issue_id,
        alertRuleId: row.alert_rule_id,
        kind: row.delivery_kind,
        requestedAt: new Date(row.requested_at),
        message: alertFromMetadata(row.metadata)
      }));
    },

    async deferTransition({ id, lease, reasonCode, deferredAt, retryAt }) {
      await database.query(
        `
          UPDATE alert_dispatch_transitions
          SET dispatch_state = CASE WHEN reconcile_attempt_count < 4 THEN 'deferred' ELSE 'quarantined' END,
              requested_at = $4,
              reconcile_attempt_count = reconcile_attempt_count + 1,
              failed_at = $3,
              failure_code = $5,
              dispatch_lease_generation = NULL,
              dispatch_lease_token = NULL
          WHERE id = $1 AND dispatch_state = 'claimed'
            AND dispatch_lease_generation = $2 AND dispatch_lease_token = $6::uuid
        `,
        [id, lease.generation, deferredAt, retryAt, reasonCode, lease.token]
      );
    },

    async sealRecipients({ transition, recipients, lease, snapshotAt }) {
      await database.transaction(async (tx) => {
        const current = await tx.query<{ id: string }>(
          `SELECT id FROM alert_dispatch_transitions WHERE id = $1 AND dispatch_state = 'claimed'
             AND dispatch_lease_generation = $2 AND dispatch_lease_token = $3::uuid FOR UPDATE`,
          [transition.id, lease.generation, lease.token]
        );
        if (!current.rows[0]) throw new Error('ALERT_TRANSITION_CLAIM_LOST');
        const metadata = JSON.stringify({ alert: transition.message });
        for (const identity of recipients) {
          if (!principalIdentityValid(identity))
            throw new Error('ALERT_RECIPIENT_IDENTITY_INVALID');
          const dedupKey = createHash('sha256')
            .update(
              `${transition.transitionId}:zalo:${identity.principalNs}:${identity.principalId}:${identity.linkGeneration}`
            )
            .digest('hex');
          await tx.query(
            `
              INSERT INTO alert_deliveries (
                id, issue_id, alert_rule_id, delivery_kind, notification_channel,
                transition_id, principal_ns, principal_id, link_generation,
                route_key, dispatch_state, requested_at, metadata, dedup_key
              ) VALUES ($1, $2, $3, $4, 'zalo', $5, 'platform_staff', $6, $7,
                        'zalo', 'pending', $8, $9::jsonb, $10)
              ON CONFLICT DO NOTHING
            `,
            [
              randomUUID(),
              transition.issueId,
              transition.alertRuleId,
              transition.kind,
              transition.transitionId,
              identity.principalId,
              identity.linkGeneration,
              transition.requestedAt,
              metadata,
              dedupKey
            ]
          );
        }
        await tx.query(
          `
            UPDATE alert_deliveries AS delivery
            SET dispatch_state = 'superseded', failure_code = 'RECIPIENT_SET_CHANGED'
            WHERE delivery.transition_id = $1
              AND delivery.dispatch_state IN ('pending', 'retryable', 'claimed')
              AND NOT EXISTS (
                SELECT 1 FROM unnest($2::text[], $3::integer[]) AS current(principal_id, link_generation)
                WHERE delivery.principal_ns = 'platform_staff'
                  AND delivery.principal_id = current.principal_id
                  AND delivery.link_generation = current.link_generation
              )
          `,
          [
            transition.transitionId,
            recipients.map((recipient) => recipient.principalId),
            recipients.map((recipient) => recipient.linkGeneration)
          ]
        );
        await tx.query(
          `
            UPDATE alert_dispatch_transitions
            SET dispatch_state = 'sealed', snapshot_at = $4, failed_at = NULL, failure_code = NULL,
                dispatch_lease_generation = NULL, dispatch_lease_token = NULL
            WHERE id = $1 AND dispatch_state = 'claimed'
              AND dispatch_lease_generation = $2 AND dispatch_lease_token = $3::uuid
          `,
          [transition.id, lease.generation, lease.token, snapshotAt]
        );
      });
    },

    async claimDue({ lease, now, limit }) {
      const result = await database.query<{
        id: string;
        principal_ns: 'platform_staff';
        principal_id: string;
        link_generation: number;
        notification_channel: string;
        metadata: unknown;
      }>(
        `
          WITH due AS (
            SELECT delivery.id
            FROM alert_deliveries AS delivery
            WHERE delivery.dispatch_state IN ('pending', 'retryable')
              AND delivery.transition_id IS NOT NULL
              AND delivery.principal_ns = 'platform_staff'
              AND delivery.principal_id IS NOT NULL
              AND delivery.link_generation > 0
              AND delivery.requested_at <= $1
              AND delivery.attempt_count < 5
              AND delivery.delivered_at IS NULL
              AND delivery.failed_at IS NULL
            ORDER BY delivery.requested_at ASC, delivery.id ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
          )
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'claimed', claimed_at = $1, claimed_by = $3,
              dispatch_lease_generation = $4, dispatch_lease_token = $5::uuid
          FROM due
          WHERE delivery.id = due.id
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true AND lease.owner = $3 AND lease.generation = $4
                AND lease.lease_token = $5::uuid AND lease.lease_until > $1
            )
          RETURNING delivery.id, delivery.principal_ns, delivery.principal_id,
                    delivery.link_generation, delivery.notification_channel, delivery.metadata
        `,
        [now, limit, lease.owner, lease.generation, lease.token]
      );
      return result.rows.map((row) => {
        if (row.notification_channel !== 'zalo') throw new Error('OPS_ALERT_CHANNEL_INVALID');
        return {
          id: row.id,
          principalNs: row.principal_ns,
          principalId: row.principal_id,
          linkGeneration: row.link_generation,
          channel: 'zalo' as const,
          message: alertFromMetadata(row.metadata)
        };
      });
    },

    async beginAttempt({ id, lease, attemptedAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'authorizing', attempt_count = attempt_count + 1,
              attempt_started_at = $3
          WHERE delivery.id = $1 AND delivery.dispatch_state = 'claimed'
            AND delivery.dispatch_lease_generation = $2 AND delivery.dispatch_lease_token = $4::uuid
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true AND lease.owner = $5 AND lease.generation = $2
                AND lease.lease_token = $4::uuid AND lease.lease_until > $3
            )
          RETURNING delivery.id
        `,
        [id, lease.generation, attemptedAt, lease.token, lease.owner]
      );
      return result.rows.length === 1;
    },

    async markProviderReady({ id, lease, authorizedAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'in_flight'
          WHERE delivery.id = $1 AND delivery.dispatch_state = 'authorizing'
            AND delivery.dispatch_lease_generation = $2 AND delivery.dispatch_lease_token = $3::uuid
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true AND lease.owner = $4 AND lease.generation = $2
                AND lease.lease_token = $3::uuid AND lease.lease_until > $5
            )
          RETURNING delivery.id
        `,
        [id, lease.generation, lease.token, lease.owner, authorizedAt]
      );
      return result.rows.length === 1;
    },

    async markSent({ id, lease, receiptId, sentAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'sent', delivered_at = $3, provider_message_id = $4,
              failed_at = NULL, failure_code = NULL
          WHERE delivery.id = $1 AND delivery.dispatch_state = 'in_flight'
            AND delivery.dispatch_lease_generation = $2 AND delivery.dispatch_lease_token = $5::uuid
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true AND lease.owner = $6 AND lease.generation = $2
                AND lease.lease_token = $5::uuid AND lease.lease_until > $3
            )
          RETURNING delivery.id
        `,
        [id, lease.generation, sentAt, receiptId ?? null, lease.token, lease.owner]
      );
      return result.rows.length === 1;
    },

    async markAmbiguous({ id, lease, failedAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries
          SET dispatch_state = 'ambiguous', failed_at = $4, failure_code = 'DELIVERY_AMBIGUOUS'
          WHERE id = $1 AND dispatch_state = 'in_flight'
            AND dispatch_lease_generation = $2 AND dispatch_lease_token = $3::uuid
          RETURNING id
        `,
        [id, lease.generation, lease.token, failedAt]
      );
      return result.rows.length === 1;
    },

    async retryKnownNotDelivered({ id, lease, failedAt, nextAttemptAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = CASE WHEN attempt_count < 5 THEN 'retryable' ELSE 'quarantined' END,
              requested_at = $4::timestamptz,
              failed_at = CASE WHEN attempt_count < 5 THEN NULL ELSE $3::timestamptz END,
              failure_code = CASE WHEN attempt_count < 5 THEN 'PROVIDER_REJECTED' ELSE 'RETRY_LIMIT_REACHED' END,
              dispatch_lease_token = NULL, dispatch_lease_generation = NULL
          WHERE delivery.id = $1 AND delivery.dispatch_state = 'in_flight'
            AND delivery.dispatch_lease_generation = $2 AND delivery.dispatch_lease_token = $5::uuid
          RETURNING delivery.id
        `,
        [id, lease.generation, failedAt, nextAttemptAt, lease.token]
      );
      return result.rows.length === 1;
    },

    async deferAttempt({ id, lease, deferredAt, retryAt, reasonCode }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries
          SET dispatch_state = CASE WHEN attempt_count < 5 THEN 'retryable' ELSE 'quarantined' END,
              requested_at = $4::timestamptz,
              failed_at = CASE WHEN attempt_count < 5 THEN NULL ELSE $3::timestamptz END,
              failure_code = $5, dispatch_lease_token = NULL, dispatch_lease_generation = NULL
          WHERE id = $1 AND dispatch_state IN ('authorizing', 'in_flight')
            AND dispatch_lease_generation = $2 AND dispatch_lease_token = $6::uuid
          RETURNING id
        `,
        [id, lease.generation, deferredAt, retryAt, reasonCode, lease.token]
      );
      return result.rows.length === 1;
    },

    async quarantine({ id, lease, reason, quarantinedAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries
          SET dispatch_state = 'quarantined', failed_at = $4, failure_code = $5,
              dispatch_lease_token = NULL, dispatch_lease_generation = NULL
          WHERE id = $1 AND dispatch_state IN ('claimed', 'authorizing')
            AND dispatch_lease_generation = $2 AND dispatch_lease_token = $3::uuid
          RETURNING id
        `,
        [id, lease.generation, lease.token, quarantinedAt, reason]
      );
      return result.rows.length === 1;
    },

    async releaseLease({ lease, releasedAt }) {
      await database.query(
        `
          UPDATE alert_sender_lease SET lease_token = NULL, lease_until = NULL, changed_at = $4
          WHERE singleton = true AND owner = $1 AND generation = $2 AND lease_token = $3::uuid
        `,
        [lease.owner, lease.generation, lease.token, releasedAt]
      );
    }
  };
}

export async function dispatchPending(input: {
  store: AlertDeliveryStore;
  verifier: OpsAlertRecipientVerifier;
  send: (
    message: SafeAlert,
    recipient: string,
    signal: AbortSignal
  ) => Promise<{ receiptId?: string }>;
  now: Date;
  signal: AbortSignal;
  owner?: string;
  leaseMilliseconds?: number;
  limit?: number;
}): Promise<{ sent: number; ambiguous: number; skipped: number }> {
  const owner = input.owner ?? 'ops_notifier';
  const leaseMilliseconds = input.leaseMilliseconds ?? 30_000;
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)));
  const lease = await input.store.acquireLease({
    owner,
    now: input.now,
    leaseUntil: new Date(input.now.getTime() + leaseMilliseconds)
  });
  if (!lease) return { sent: 0, ambiguous: 0, skipped: 0 };

  let sent = 0;
  let ambiguous = 0;
  let skipped = 0;
  try {
    const transitions = await input.store.claimTransitions({ lease, now: input.now, limit });
    for (const transition of transitions) {
      let recipientSet: CurrentAdminRecipients;
      try {
        recipientSet = await input.verifier.listCurrentAdminRecipients();
      } catch {
        recipientSet = { status: 'unavailable', reasonCode: 'VERIFIER_UNAVAILABLE' };
      }
      if (!identitySetIsComplete(recipientSet)) {
        const reason =
          recipientSet.status === 'unavailable' ? recipientSet.reasonCode : 'LEGACY_LINK_IDENTITY';
        await input.store.deferTransition({
          id: transition.id,
          lease,
          reasonCode: reason,
          deferredAt: input.now,
          retryAt: new Date(input.now.getTime() + 30_000)
        });
        skipped += 1;
        continue;
      }
      await input.store.sealRecipients({
        transition,
        recipients: recipientSet.recipients,
        lease,
        snapshotAt: input.now
      });
    }

    const deliveries = await input.store.claimDue({ lease, now: input.now, limit });
    for (const delivery of deliveries) {
      if (input.signal.aborted) {
        await input.store.deferAttempt({
          id: delivery.id,
          lease,
          deferredAt: input.now,
          retryAt: new Date(input.now.getTime() + 1_000),
          reasonCode: 'NOTIFIER_STOPPING'
        });
        skipped += 1;
        continue;
      }
      const started = await input.store.beginAttempt({
        id: delivery.id,
        lease,
        attemptedAt: input.now
      });
      if (!started) {
        skipped += 1;
        continue;
      }

      let authorization;
      try {
        authorization = await input.verifier.authorizeForSend({
          principalNs: delivery.principalNs,
          principalId: delivery.principalId,
          linkGeneration: delivery.linkGeneration
        });
      } catch {
        authorization = {
          status: 'unavailable' as const,
          reasonCode: 'VERIFIER_UNAVAILABLE' as const
        };
      }
      if (authorization.status !== 'allowed') {
        if (authorization.status === 'revoked') {
          await input.store.quarantine({
            id: delivery.id,
            lease,
            reason: 'recipient_revoked',
            quarantinedAt: input.now
          });
        } else {
          await input.store.deferAttempt({
            id: delivery.id,
            lease,
            deferredAt: input.now,
            retryAt: new Date(input.now.getTime() + 30_000),
            reasonCode: authorization.reasonCode
          });
        }
        skipped += 1;
        continue;
      }
      if (input.signal.aborted) {
        await input.store.deferAttempt({
          id: delivery.id,
          lease,
          deferredAt: input.now,
          retryAt: new Date(input.now.getTime() + 1_000),
          reasonCode: 'NOTIFIER_STOPPING'
        });
        skipped += 1;
        continue;
      }
      const ready = await input.store.markProviderReady({
        id: delivery.id,
        lease,
        authorizedAt: input.now
      });
      if (!ready) {
        skipped += 1;
        continue;
      }
      if (input.signal.aborted) {
        await input.store.deferAttempt({
          id: delivery.id,
          lease,
          deferredAt: input.now,
          retryAt: new Date(input.now.getTime() + 1_000),
          reasonCode: 'NOTIFIER_STOPPING'
        });
        skipped += 1;
        continue;
      }
      try {
        const result = await input.send(
          delivery.message,
          authorization.recipientReference,
          input.signal
        );
        const recorded = await input.store.markSent({
          id: delivery.id,
          lease,
          ...(result.receiptId ? { receiptId: result.receiptId } : {}),
          sentAt: input.now
        });
        if (recorded) sent += 1;
        else {
          await input.store.markAmbiguous({ id: delivery.id, lease, failedAt: input.now });
          ambiguous += 1;
        }
      } catch (error) {
        if (error instanceof KnownNotDeliveredError) {
          const retryAfter = Math.max(1_000, Math.min(15 * 60_000, error.retryAfterMilliseconds));
          await input.store.retryKnownNotDelivered({
            id: delivery.id,
            lease,
            failedAt: input.now,
            nextAttemptAt: new Date(input.now.getTime() + retryAfter)
          });
          skipped += 1;
          continue;
        }
        await input.store.markAmbiguous({ id: delivery.id, lease, failedAt: input.now });
        ambiguous += 1;
      }
    }
    return { sent, ambiguous, skipped };
  } finally {
    await input.store.releaseLease({ lease, releasedAt: input.now });
  }
}
