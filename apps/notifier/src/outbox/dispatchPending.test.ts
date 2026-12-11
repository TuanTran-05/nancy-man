import { describe, expect, it, vi } from 'vitest';

import {
  dispatchPending,
  KnownNotDeliveredError,
  type AlertDeliveryStore
} from './dispatchPending.js';
import type { SafeAlert } from '../channels/safeAlert.js';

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

function makeStore(events: string[] = []): AlertDeliveryStore {
  return {
    acquireLease: async () => ({ owner: 'ops_notifier', token: 'lease-1', generation: 4 }),
    claimDue: async () => [
      {
        id: 'delivery-1',
        recipientId: 'platform_staff:auth-1',
        recipientGeneration: 2,
        channel: 'zalo',
        recipientReference: 'recipient-ref',
        message
      }
    ],
    beginAttempt: async () => {
      events.push('attempt');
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
    quarantine: async () => {
      events.push('quarantined');
      return true;
    },
    releaseLease: async () => undefined
  };
}

const run = (input: {
  store: AlertDeliveryStore;
  recipientCheck: (id: string, generation: number) => Promise<'allowed' | 'revoked' | 'unavailable'>;
  send: (message: SafeAlert, recipient: string, signal: AbortSignal) => Promise<{ receiptId?: string }>;
}) =>
  dispatchPending({
    ...input,
    now: new Date('2026-08-22T08:10:00.000Z'),
    signal: new AbortController().signal
  });

describe('dispatchPending', () => {
  it('does not send after a recipient link or role is revoked', async () => {
    const events: string[] = [];
    const send = vi.fn(async () => ({}));

    await expect(
      run({
        store: makeStore(events),
        recipientCheck: async () => 'revoked',
        send
      })
    ).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 1 });

    expect(send).not.toHaveBeenCalled();
    expect(events).toEqual(['quarantined']);
  });

  it('fails closed and quarantines platform staff while no verifier is installed', async () => {
    const events: string[] = [];
    const send = vi.fn(async () => ({}));

    await expect(
      run({
        store: makeStore(events),
        recipientCheck: async () => 'unavailable',
        send
      })
    ).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 1 });

    expect(send).not.toHaveBeenCalled();
    expect(events).toEqual(['quarantined']);
  });

  it('records the attempt before sending and marks a provider timeout ambiguous', async () => {
    const events: string[] = [];

    await expect(
      run({
        store: makeStore(events),
        recipientCheck: async () => 'allowed',
        send: async () => {
          events.push('send');
          throw new Error('provider timed out after dispatch');
        }
      })
    ).resolves.toEqual({ sent: 0, ambiguous: 1, skipped: 0 });

    expect(events).toEqual(['attempt', 'send', 'ambiguous']);
  });

  it('does not dispatch when another owner holds the durable lease', async () => {
    const events: string[] = [];
    const store = makeStore(events);
    store.acquireLease = async () => null;
    const send = vi.fn(async () => ({}));

    await expect(
      run({ store, recipientCheck: async () => 'allowed', send })
    ).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 0 });

    expect(send).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('backs off a provider 429 only when the provider definitely rejected delivery', async () => {
    const events: string[] = [];
    const store = makeStore(events);
    store.retryKnownNotDelivered = async (input) => {
      events.push('retry');
      expect(input.nextAttemptAt).toEqual(new Date('2026-08-22T08:10:02.000Z'));
      return true;
    };

    await expect(
      run({
        store,
        recipientCheck: async () => 'allowed',
        send: async () => {
          throw new KnownNotDeliveredError('provider rate limited', 2_000);
        }
      })
    ).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 1 });

    expect(events).toEqual(['attempt', 'retry']);
  });
});
