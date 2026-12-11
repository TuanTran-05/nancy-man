import { randomUUID } from 'node:crypto';

import type { SafeAlert } from '../channels/safeAlert.js';

export type SenderLease = {
  owner: string;
  token: string;
  generation: number;
};

export type PendingAlertDelivery = {
  id: string;
  recipientId: string;
  recipientGeneration: number;
  channel: 'zalo' | 'email';
  recipientReference: string;
  message: SafeAlert;
};

export type AlertDeliveryStore = {
  acquireLease(input: {
    owner: string;
    now: Date;
    leaseUntil: Date;
  }): Promise<SenderLease | null>;
  claimDue(input: {
    lease: SenderLease;
    now: Date;
    limit: number;
  }): Promise<PendingAlertDelivery[]>;
  beginAttempt(input: { id: string; lease: SenderLease; attemptedAt: Date }): Promise<boolean>;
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
  quarantine(input: {
    id: string;
    lease: SenderLease;
    reason: 'recipient_revoked' | 'recipient_unavailable';
    quarantinedAt: Date;
  }): Promise<boolean>;
  releaseLease(input: { lease: SenderLease; releasedAt: Date }): Promise<void>;
};

export type RecipientCheck = (
  recipientId: string,
  generation: number
) => Promise<'allowed' | 'revoked' | 'unavailable'>;

export class KnownNotDeliveredError extends Error {
  constructor(
    message: string,
    public readonly retryAfterMilliseconds: number
  ) {
    super(message);
    this.name = 'KnownNotDeliveredError';
  }
}

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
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

/** PostgreSQL lease/CAS adapter used by the independent notifier process. */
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
          SET dispatch_state = CASE WHEN dispatch_state = 'in_flight' THEN 'ambiguous' ELSE 'pending' END,
              failed_at = CASE WHEN dispatch_state = 'in_flight' THEN $2 ELSE failed_at END,
              failure_code = CASE WHEN dispatch_state = 'in_flight' THEN 'SENDER_LEASE_EXPIRED' ELSE failure_code END,
              dispatch_lease_token = NULL,
              dispatch_lease_generation = NULL
          WHERE dispatch_state IN ('claimed', 'in_flight')
            AND dispatch_lease_token IS DISTINCT FROM $1::uuid
        `,
        [lease.token, now]
      );
      return lease;
    },

    async claimDue({ lease, now, limit }) {
      const result = await database.query<{
        id: string;
        recipient_ref: string;
        recipient_generation: number;
        notification_channel: 'zalo' | 'email';
        metadata: unknown;
      }>(
        `
          WITH due AS (
            SELECT delivery.id
            FROM alert_deliveries AS delivery
            WHERE delivery.dispatch_state IN ('pending', 'retryable')
              AND delivery.transition_id IS NOT NULL
              AND delivery.recipient_ref IS NOT NULL
              AND delivery.recipient_generation IS NOT NULL
              AND delivery.requested_at <= $1
              AND delivery.attempt_count < 5
              AND delivery.delivered_at IS NULL
              AND delivery.failed_at IS NULL
            ORDER BY delivery.requested_at ASC, delivery.id ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
          )
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'claimed',
              claimed_at = $1,
              claimed_by = $3,
              dispatch_lease_generation = $4,
              dispatch_lease_token = $5::uuid
          FROM due
          WHERE delivery.id = due.id
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true
                AND lease.owner = $3
                AND lease.generation = $4
                AND lease.lease_token = $5::uuid
                AND lease.lease_until > $1
            )
          RETURNING delivery.id, delivery.recipient_ref, delivery.recipient_generation,
                    delivery.notification_channel, delivery.metadata
        `,
        [now, limit, lease.owner, lease.generation, lease.token]
      );
      return result.rows.map((row) => {
        const metadata = objectValue(row.metadata);
        const recipientReference = metadata.recipientReference;
        if (typeof recipientReference !== 'string' || recipientReference.length === 0)
          throw new Error('OPS_ALERT_RECIPIENT_INVALID');
        return {
          id: row.id,
          recipientId: row.recipient_ref,
          recipientGeneration: row.recipient_generation,
          channel: row.notification_channel,
          recipientReference,
          message: alertFromMetadata(row.metadata)
        };
      });
    },

    async beginAttempt({ id, lease, attemptedAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'in_flight',
              attempt_count = attempt_count + 1,
              attempt_started_at = $3
          WHERE delivery.id = $1
            AND delivery.dispatch_state = 'claimed'
            AND delivery.dispatch_lease_generation = $2
            AND delivery.dispatch_lease_token = $4::uuid
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true AND lease.owner = $5
                AND lease.generation = $2 AND lease.lease_token = $4::uuid
                AND lease.lease_until > $3
            )
          RETURNING delivery.id
        `,
        [id, lease.generation, attemptedAt, lease.token, lease.owner]
      );
      return result.rows.length === 1;
    },

    async markSent({ id, lease, receiptId, sentAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries AS delivery
          SET dispatch_state = 'sent', delivered_at = $3,
              provider_message_id = $4, failed_at = NULL, failure_code = NULL
          WHERE delivery.id = $1 AND delivery.dispatch_state = 'in_flight'
            AND delivery.dispatch_lease_generation = $2
            AND delivery.dispatch_lease_token = $5::uuid
            AND EXISTS (
              SELECT 1 FROM alert_sender_lease AS lease
              WHERE lease.singleton = true AND lease.owner = $6
                AND lease.generation = $2 AND lease.lease_token = $5::uuid
                AND lease.lease_until > $3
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
              requested_at = $4,
              failed_at = CASE WHEN attempt_count < 5 THEN NULL ELSE $3 END,
              failure_code = CASE WHEN attempt_count < 5 THEN 'PROVIDER_REJECTED' ELSE 'RETRY_LIMIT_REACHED' END,
              dispatch_lease_token = NULL,
              dispatch_lease_generation = NULL
          WHERE delivery.id = $1 AND delivery.dispatch_state = 'in_flight'
            AND delivery.dispatch_lease_generation = $2
            AND delivery.dispatch_lease_token = $5::uuid
          RETURNING delivery.id
        `,
        [id, lease.generation, failedAt, nextAttemptAt, lease.token]
      );
      return result.rows.length === 1;
    },

    async quarantine({ id, lease, reason, quarantinedAt }) {
      const result = await database.query<{ id: string }>(
        `
          UPDATE alert_deliveries
          SET dispatch_state = 'quarantined', failed_at = $4, failure_code = $5
          WHERE id = $1 AND dispatch_state = 'claimed'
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
          UPDATE alert_sender_lease
          SET lease_token = NULL, lease_until = NULL, changed_at = $4
          WHERE singleton = true AND owner = $1 AND generation = $2 AND lease_token = $3::uuid
        `,
        [lease.owner, lease.generation, lease.token, releasedAt]
      );
    }
  };
}

export async function dispatchPending(input: {
  store: AlertDeliveryStore;
  recipientCheck: RecipientCheck;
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
    const deliveries = await input.store.claimDue({
      lease,
      now: input.now,
      limit: Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)))
    });
    for (const delivery of deliveries) {
      if (input.signal.aborted) {
        skipped += 1;
        continue;
      }

      let recipientStatus: Awaited<ReturnType<RecipientCheck>>;
      try {
        recipientStatus = await input.recipientCheck(
          delivery.recipientId,
          delivery.recipientGeneration
        );
      } catch {
        recipientStatus = 'unavailable';
      }
      if (recipientStatus !== 'allowed') {
        await input.store.quarantine({
          id: delivery.id,
          lease,
          reason: recipientStatus === 'revoked' ? 'recipient_revoked' : 'recipient_unavailable',
          quarantinedAt: input.now
        });
        skipped += 1;
        continue;
      }

      if (input.signal.aborted) {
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

      try {
        const result = await input.send(delivery.message, delivery.recipientReference, input.signal);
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
