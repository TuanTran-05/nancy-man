import { issueTelemetryContextToken } from '../../../../../packages/security/src/telemetry/contextToken.js';
import { describe, expect, it } from 'vitest';

import { createBrowserIngestService, type IngestStore } from './browserIngest.js';

const validBrowserEnvelope = {
  schemaVersion: 1,
  eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
  idempotencyKey: 'idem-0123456789abcdef',
  capturedAt: '2026-08-22T08:00:00.000Z',
  source: 'browser',
  level: 'error',
  error: {
    name: 'Error',
    code: 'BROWSER_EXCEPTION',
    safeMessage: 'Failed to load students'
  },
  context: {
    release: '0123456789abcdef0123456789abcdef01234567',
    service: 'edutrack-web',
    environment: 'production',
    route: '/students'
  }
} as const;

function createStore(): IngestStore & { inserted: unknown[] } {
  const inserted: unknown[] = [];
  return {
    inserted,
    findBrowserClient: async (projectKey) =>
      projectKey === 'public-browser-key'
        ? {
            id: '8d771951-51be-451a-9c34-c77e32a7303d',
            clientKind: 'browser',
            status: 'active',
            allowedOrigins: ['https://thienuy.edu.vn']
          }
        : null,
    insertRaw: async (record) => {
      inserted.push(record);
      return { duplicate: false };
    },
    insertMetricsSummary: async (record) => {
      inserted.push(record);
      return { duplicate: false };
    }
  };
}

function createRealtimeMetricsSummary(
  bucketStart = '2026-08-23T08:00:00.000Z',
  roleBucket: 'admin' | 'teacher' | 'accounting' | 'office' | 'parent' | 'student' | 'anonymous' | 'other' = 'admin'
) {
  return {
    schemaVersion: 1,
    eventType: 'realtime_metrics_summary',
    contractVersion: 1,
    eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
    idempotencyKey: `rtm:${Math.floor(Date.parse(bucketStart) / 1_000)}:0123456789ABCDEFGH:1`,
    capturedAt: '2026-08-23T08:00:10.000Z',
    source: 'browser',
    context: {
      release: '0123456789abcdef0123456789abcdef01234567',
      service: 'edutrack-web',
      portal: 'staff',
      environment: 'production',
      roleBucket,
      v2BundleEnabled: true,
      sampleType: 'periodic'
    },
    summary: {
      bucketStart,
      windowDurationMs: 300_000,
      counters: {
        v2StreamOpens: 0,
        v2StreamCloses: 0,
        v2StreamReconnects: 0,
        v1StreamOpens: 0,
        v1StreamCloses: 0,
        v2CloseByReason: {
          normal: 0,
          error: 0,
          leaseExpiry: 0,
          outage: 0,
          ownerSwitch: 0,
          auth: 0,
          cap429: 0,
          accessReset: 0,
          unmount: 0
        },
        ownerSwitchesToV2: 0,
        ownerSwitchesToV1: 0,
        ownerFlapCycles: 0,
        fallbackToV1ByReason: {
          watchdog: 0,
          auth: 0,
          capacity: 0,
          degraded: 0,
          unmanaged: 0
        },
        fallbackToPoll: 0,
        fallback413: 0,
        capabilityMissing: 0,
        recoveryProbeAttempts: 0,
        recoveryProbeSuccesses: 0,
        recoveryProbeFailures: 0,
        subscriptionPostsOk: 0,
        subscriptionPostsSuperseded: 0,
        subscriptionPosts409: 0,
        subscriptionPosts413: 0,
        subscriptionPosts429: 0,
        subscriptionPostsOther4xx: 0,
        subscriptionPosts5xx: 0,
        subscriptionPostsAborted: 0,
        subscriptionPostsNetworkError: 0,
        watchdogResends: 0,
        otherRealtimeHttpRequests: 0,
        http401: 0,
        http403: 0,
        http429: 0,
        http503: 0,
        otherRealtimeHttp5xx: 0,
        v2Snapshots: 0,
        v2SnapshotTopics: 0,
        v2SnapshotLegacy: 0,
        v1Snapshots: 0,
        topicChanges: 0,
        legacyFrames: 0,
        configFrames: 0,
        storeResets: 0,
        outOfOrder: 0,
        duplicates: 0,
        resyncs: 0,
        queryFamiliesInvalidated: 0,
        visibleRefetchesScheduled: 0,
        safetyReconciliations: 0
      },
      histograms: {
        subscriptionGenerationLagMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
        eventTouchToReceiptMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
        receiptToQuerySettledMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
        eventTouchToQuerySettledMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) }
      }
    }
  };
}

describe('browser ingestion service', () => {
  it('only accepts an allowed origin and stores a freshly sanitized, signed identity', async () => {
    const store = createStore();
    const token = issueTelemetryContextToken(
      {
        audience: 'edutrack-ops-ingest',
        channel: 'browser',
        userRef: 'USR_123',
        role: 'teacher',
        displayLabel: 'Teacher',
        sessionHash: 'a'.repeat(64),
        nonce: 'context-nonce'
      },
      { keyId: 'browser-1', key: 'context-signing-key', now: new Date('2026-08-22T08:00:00.000Z') }
    );
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: { 'browser-1': 'context-signing-key' },
      rateLimiter: { allow: async () => true },
      now: () => new Date('2026-08-22T08:00:30.000Z')
    });

    const result = await service.ingest({
      origin: 'https://thienuy.edu.vn',
      projectKey: 'public-browser-key',
      clientIp: '203.0.113.10',
      rawBody: JSON.stringify({
        ...validBrowserEnvelope,
        error: { ...validBrowserEnvelope.error, safeMessage: 'Bearer should-redact' },
        context: { ...validBrowserEnvelope.context, telemetryContextToken: token }
      })
    });

    expect(result).toEqual({
      status: 202,
      accepted: true,
      duplicate: false,
      eventId: validBrowserEnvelope.eventId
    });
    expect(store.inserted).toHaveLength(1);
    expect(JSON.stringify(store.inserted[0])).not.toContain(token);
    expect(store.inserted[0]).toMatchObject({
      payload: {
        identity: { userRef: 'USR_123', role: 'teacher', sessionHash: 'a'.repeat(64) }
      },
      redacted: true
    });
  });

  it('rejects disallowed origins and payloads larger than 64 KiB before writing', async () => {
    const store = createStore();
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: {},
      rateLimiter: { allow: async () => true }
    });

    await expect(
      service.ingest({
        origin: 'https://attacker.example',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: JSON.stringify(validBrowserEnvelope)
      })
    ).resolves.toMatchObject({ status: 403, code: 'ORIGIN_NOT_ALLOWED' });

    await expect(
      service.ingest({
        origin: 'https://thienuy.edu.vn',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: 'x'.repeat(64 * 1024 + 1)
      })
    ).resolves.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    expect(store.inserted).toHaveLength(0);
  });

  it('rejects a metrics idempotency key paired with a different valid bucket before writes', async () => {
    const store = createStore();
    const rateLimitInputs: unknown[] = [];
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: {},
      rateLimiter: {
        allow: async (request) => {
          rateLimitInputs.push(request);
          return true;
        }
      },
      now: () => new Date('2026-08-23T08:00:30.000Z')
    });
    const summary = createRealtimeMetricsSummary('2026-08-22T08:00:00.000Z');
    summary.summary.bucketStart = '2026-08-23T08:00:00.000Z';

    await expect(
      service.ingest({
        origin: 'https://thienuy.edu.vn',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: JSON.stringify(summary)
      })
    ).resolves.toMatchObject({ status: 400, code: 'INVALID_IDEMPOTENCY_KEY' });
    expect(rateLimitInputs).toHaveLength(0);
    expect(store.inserted).toHaveLength(0);
  });

  it('strictly rejects a telemetry context token in a metrics body before rate limiting or writes', async () => {
    const store = createStore();
    const rateLimitInputs: unknown[] = [];
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: {},
      rateLimiter: {
        allow: async (request) => {
          rateLimitInputs.push(request);
          return true;
        }
      },
      now: () => new Date('2026-08-23T08:00:30.000Z')
    });
    const summary = createRealtimeMetricsSummary();
    (summary.context as Record<string, unknown>).telemetryContextToken = 'body-token';

    await expect(
      service.ingest({
        origin: 'https://thienuy.edu.vn',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: JSON.stringify(summary),
        telemetryContextToken: 'header-token'
      })
    ).resolves.toMatchObject({ status: 400, code: 'INVALID_METRICS_SUMMARY' });
    expect(rateLimitInputs).toHaveLength(0);
    expect(store.inserted).toHaveLength(0);
  });

  it('rejects unsafe and over-bound metrics counters', async () => {
    const service = createBrowserIngestService({
      store: createStore(),
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: {},
      rateLimiter: { allow: async () => true },
      now: () => new Date('2026-08-23T08:00:30.000Z')
    });
    const unsafe = createRealtimeMetricsSummary();
    unsafe.summary.counters.v2StreamOpens = 1e18;
    const overLimit = createRealtimeMetricsSummary();
    overLimit.summary.counters.v2StreamOpens = 1_000_001;
    const overHistogramLimit = createRealtimeMetricsSummary();
    overHistogramLimit.summary.histograms.subscriptionGenerationLagMs = {
      count: 1_000_001,
      sumMs: 1_000_001,
      maxMs: 1,
      buckets: [1_000_001, ...Array(11).fill(0)]
    };

    for (const summary of [unsafe, overLimit, overHistogramLimit]) {
      await expect(
        service.ingest({
          origin: 'https://thienuy.edu.vn',
          projectKey: 'public-browser-key',
          clientIp: '203.0.113.10',
          rawBody: JSON.stringify(summary)
        })
      ).resolves.toMatchObject({ status: 400, code: 'INVALID_METRICS_SUMMARY' });
    }
  });

  it('rejects metrics bodies above 8 KiB and invalid idempotency key grammar', async () => {
    const store = createStore();
    const rateLimitInputs: unknown[] = [];
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: {},
      rateLimiter: {
        allow: async (request) => {
          rateLimitInputs.push(request);
          return true;
        }
      },
      now: () => new Date('2026-08-23T08:00:30.000Z')
    });
    const oversized = JSON.stringify(createRealtimeMetricsSummary()).padEnd(8 * 1024 + 1, ' ');
    const malformedKey = createRealtimeMetricsSummary();
    malformedKey.idempotencyKey = 'free-form-user-data-is-not-valid';

    await expect(
      service.ingest({
        origin: 'https://thienuy.edu.vn',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: oversized
      })
    ).resolves.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    await expect(
      service.ingest({
        origin: 'https://thienuy.edu.vn',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: JSON.stringify(malformedKey)
      })
    ).resolves.toMatchObject({ status: 400, code: 'INVALID_IDEMPOTENCY_KEY' });
    expect(rateLimitInputs).toHaveLength(0);
    expect(store.inserted).toHaveLength(0);
  });

  it('derives metrics rate-limit shards and session identity from the signed header token', async () => {
    const store = createStore();
    const rateLimitInputs: Array<Record<string, unknown>> = [];
    const token = (role: string) =>
      issueTelemetryContextToken(
        {
          audience: 'edutrack-ops-ingest',
          channel: 'browser',
          userRef: 'USR_123',
          role,
          displayLabel: 'Browser user',
          sessionHash: 'b'.repeat(64),
          nonce: `nonce-${role}`
        },
        {
          keyId: 'browser-1',
          key: 'context-signing-key',
          now: new Date('2026-08-23T08:00:00.000Z')
        }
      );
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      browserContextKeyring: { 'browser-1': 'context-signing-key' },
      rateLimiter: {
        allow: async (request) => {
          rateLimitInputs.push(request);
          return true;
        }
      },
      now: () => new Date('2026-08-23T08:00:30.000Z')
    });

    for (const role of ['teacher', 'accounting']) {
      await expect(
        service.ingest({
          origin: 'https://thienuy.edu.vn',
          projectKey: 'public-browser-key',
          clientIp: '203.0.113.10',
          telemetryContextToken: token(role),
          rawBody: JSON.stringify(createRealtimeMetricsSummary())
        })
      ).resolves.toMatchObject({ status: 202, accepted: true, duplicate: false });
    }

    expect(rateLimitInputs).toHaveLength(2);
    expect(rateLimitInputs[0]).toMatchObject({
      sessionHash: 'b'.repeat(64),
      eventType: 'realtime_metrics_summary'
    });
    expect(rateLimitInputs[1]).toMatchObject({
      sessionHash: 'b'.repeat(64),
      eventType: 'realtime_metrics_summary'
    });
    expect(rateLimitInputs[0]?.fingerprint).not.toBe(rateLimitInputs[1]?.fingerprint);
    expect(store.inserted).toHaveLength(2);
  });

  it('rejects retired origin https://tracuu.thienuy.edu.vn even when listed in client allowedOrigins', async () => {
    const store = createStore();
    store.findBrowserClient = async () => ({
      id: '8d771951-51be-451a-9c34-c77e32a7303d',
      clientKind: 'browser',
      status: 'active',
      allowedOrigins: [
        'https://vps.thienuy.edu.vn',
        'https://esp.thienuy.edu.vn',
        'https://tracuu.thienuy.edu.vn'
      ]
    });
    const service = createBrowserIngestService({
      store,
      sessionPepper: 'telemetry-pepper',
      rateLimiter: { allow: async () => true }
    });

    await expect(
      service.ingest({
        origin: 'https://tracuu.thienuy.edu.vn',
        projectKey: 'public-browser-key',
        clientIp: '203.0.113.10',
        rawBody: JSON.stringify(validBrowserEnvelope)
      })
    ).resolves.toEqual({
      status: 403,
      accepted: false,
      code: 'ORIGIN_NOT_ALLOWED'
    });
    expect(store.inserted).toHaveLength(0);
  });
});
