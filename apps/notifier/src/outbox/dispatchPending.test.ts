import { describe, expect, it, vi } from 'vitest';

import {
  dispatchPending,
  KnownNotDeliveredError,
  type AlertDeliveryStore,
  type PendingAlertDelivery,
  type PendingAlertTransition
} from './dispatchPending.js';
import type {
  OpsAlertRecipientIdentity,
  OpsAlertRecipientVerifier
} from './opsAlertRecipientVerifier.js';
import type { SafeAlert } from '../channels/safeAlert.js';

const identity: OpsAlertRecipientIdentity = {
  principalNs: 'platform_staff',
  principalId: 'auth-1',
  linkGeneration: 2
};

const message: SafeAlert = {
  severity: 'critical',
  issueId: 'ISS_01K3ZABCDEF0123456789ABCDE',
  title: 'Database unavailable',
  service: 'edutrack-api',
  release: '0123456789abcdef0123456789abcdef01234567',
  occurrenceCount: 1,
  firstSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  lastSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  issueUrl: 'https://man.thienuy.edu.vn/issues/ISS_01K3ZABCDEF0123456789ABCDE'
};

const transition: PendingAlertTransition = {
  id: 'parent-1',
  transitionId: 'event-1',
  issueId: message.issueId,
  alertRuleId: 'rule-1',
  kind: 'new',
  requestedAt: new Date('2026-08-22T08:00:00.000Z'),
  message
};

const delivery: PendingAlertDelivery = {
  id: 'delivery-1',
  principalNs: identity.principalNs,
  principalId: identity.principalId,
  linkGeneration: identity.linkGeneration,
  channel: 'zalo',
  message
};

function makeStore(events: string[] = []): AlertDeliveryStore {
  return {
    acquireLease: async () => ({ owner: 'ops_notifier', token: 'lease-1', generation: 4 }),
    claimTransitions: async () => [transition],
    deferTransition: async () => {
      events.push('transition-deferred');
    },
    sealRecipients: async ({ recipients }) => {
      events.push(`sealed:${recipients.map((recipient) => recipient.principalId).join(',')}`);
    },
    claimDue: async () => [delivery],
    beginAttempt: async () => {
      events.push('attempt');
      return true;
    },
    markProviderReady: async () => {
      events.push('provider-ready');
      return true;
    },
    markSent: async () => {
      events.push('sent');
      return true;
    },
    markAmbiguous: async () => {
      events.push('ambiguous');
      return true;
    },
    retryKnownNotDelivered: async () => {
      events.push('retry');
      return true;
    },
    deferAttempt: async () => {
      events.push('attempt-deferred');
      return true;
    },
    quarantine: async () => {
      events.push('quarantined');
      return true;
    },
    releaseLease: async () => {
      events.push('released');
    }
  };
}

function makeVerifier(
  input: {
    list?: OpsAlertRecipientVerifier['listCurrentAdminRecipients'];
    authorize?: OpsAlertRecipientVerifier['authorizeForSend'];
  } = {}
): OpsAlertRecipientVerifier {
  return {
    listCurrentAdminRecipients:
      input.list ?? (async () => ({ status: 'available', recipients: [identity] })),
    authorizeForSend:
      input.authorize ??
      (async () => ({ status: 'allowed', recipientReference: 'memory-only-ref' }))
  };
}

const run = (input: {
  store: AlertDeliveryStore;
  verifier: OpsAlertRecipientVerifier;
  send: (
    message: SafeAlert,
    recipient: string,
    signal: AbortSignal
  ) => Promise<{ receiptId?: string }>;
}) =>
  dispatchPending({
    ...input,
    now: new Date('2026-08-22T08:10:00.000Z'),
    signal: new AbortController().signal
  });

describe('dispatchPending', () => {
  it('defers the whole transition when recipient reconciliation is unavailable', async () => {
    const events: string[] = [];
    const store = makeStore(events);
    store.claimDue = async () => [];
    const send = vi.fn(async () => ({}));
    const verifier = makeVerifier({
      list: async () => ({ status: 'unavailable', reasonCode: 'PLATFORM_VERIFIER_UNAVAILABLE' })
    });

    await expect(run({ store, verifier, send })).resolves.toEqual({
      sent: 0,
      ambiguous: 0,
      skipped: 1
    });
    expect(events).toEqual(['transition-deferred', 'released']);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not seal a partial or malformed Platform recipient set', async () => {
    const events: string[] = [];
    const store = makeStore(events);
    store.claimDue = async () => [];
    const verifier = makeVerifier({
      list: async () => ({
        status: 'available',
        recipients: [{ principalNs: 'ops_user', principalId: '42', linkGeneration: 0 } as never]
      })
    });

    await run({ store, verifier, send: async () => ({}) });
    expect(events).toEqual(['transition-deferred', 'released']);
  });

  it('snapshots the full dispatch-time set and authorizes after the durable attempt', async () => {
    const events: string[] = [];
    const store = makeStore(events);
    const lateLinkedAdmin = { ...identity, principalId: 'auth-2', linkGeneration: 1 };
    const verifier = makeVerifier({
      list: async () => ({ status: 'available', recipients: [identity, lateLinkedAdmin] }),
      authorize: async (recipient) => {
        events.push(`authorize:${recipient.principalId}:${recipient.linkGeneration}`);
        return { status: 'allowed', recipientReference: 'memory-only-ref' };
      }
    });
    const send = vi.fn(async (_alert, recipient) => {
      events.push(`send:${recipient}`);
      return { receiptId: 'provider-stub-1' };
    });

    await expect(run({ store, verifier, send })).resolves.toEqual({
      sent: 1,
      ambiguous: 0,
      skipped: 0
    });
    expect(events).toEqual([
      'sealed:auth-1,auth-2',
      'attempt',
      'authorize:auth-1:2',
      'provider-ready',
      'send:memory-only-ref',
      'sent',
      'released'
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not call the provider after a final role or link revocation', async () => {
    const events: string[] = [];
    const send = vi.fn(async () => ({}));
    const verifier = makeVerifier({ authorize: async () => ({ status: 'revoked' }) });

    await expect(run({ store: makeStore(events), verifier, send })).resolves.toEqual({
      sent: 0,
      ambiguous: 0,
      skipped: 1
    });
    expect(events).toEqual(['sealed:auth-1', 'attempt', 'quarantined', 'released']);
    expect(send).not.toHaveBeenCalled();
  });

  it('defers a final-check outage without marking the provider attempt ambiguous', async () => {
    const events: string[] = [];
    const send = vi.fn(async () => ({}));
    const verifier = makeVerifier({
      authorize: async () => ({ status: 'unavailable', reasonCode: 'VERIFIER_UNAVAILABLE' })
    });

    await expect(run({ store: makeStore(events), verifier, send })).resolves.toEqual({
      sent: 0,
      ambiguous: 0,
      skipped: 1
    });
    expect(events).toEqual(['sealed:auth-1', 'attempt', 'attempt-deferred', 'released']);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not dispatch when another owner holds the durable lease', async () => {
    const events: string[] = [];
    const store = makeStore(events);
    store.acquireLease = async () => null;
    const send = vi.fn(async () => ({}));

    await expect(run({ store, verifier: makeVerifier(), send })).resolves.toEqual({
      sent: 0,
      ambiguous: 0,
      skipped: 0
    });
    expect(send).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('records provider timeouts as ambiguous and backs off only a definite provider rejection', async () => {
    const timeoutEvents: string[] = [];
    await expect(
      run({
        store: makeStore(timeoutEvents),
        verifier: makeVerifier(),
        send: async () => {
          throw new Error('provider timeout after dispatch');
        }
      })
    ).resolves.toEqual({ sent: 0, ambiguous: 1, skipped: 0 });
    expect(timeoutEvents).toContain('ambiguous');

    const retryEvents: string[] = [];
    const retryStore = makeStore(retryEvents);
    retryStore.retryKnownNotDelivered = async (input) => {
      expect(input.nextAttemptAt).toEqual(new Date('2026-08-22T08:10:02.000Z'));
      retryEvents.push('retry');
      return true;
    };
    await expect(
      run({
        store: retryStore,
        verifier: makeVerifier(),
        send: async () => {
          throw new KnownNotDeliveredError('provider rate limited', 2_000);
        }
      })
    ).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 1 });
    expect(retryEvents).toContain('retry');
  });
});
