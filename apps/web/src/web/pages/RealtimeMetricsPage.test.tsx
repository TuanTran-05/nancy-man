// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RealtimeBrowserMetricsResponse, SessionInfo } from '../api.js';
import { RealtimeMetricsPage } from './RealtimeMetricsPage.js';

afterEach(() => cleanup());

const baseSession: SessionInfo = {
  userId: 'user-viewer',
  username: 'viewer',
  role: 'ops_viewer',
  csrfToken: 'csrf-token'
};

function makeCounters(
  overrides: Partial<RealtimeBrowserMetricsResponse['totals']['counters']> = {}
): RealtimeBrowserMetricsResponse['totals']['counters'] {
  return {
    v2StreamOpens: 10,
    v2StreamCloses: 2,
    v2StreamReconnects: 1,
    v1StreamOpens: 1,
    v1StreamCloses: 0,
    v2CloseByReason: {
      normal: 1,
      error: 0,
      leaseExpiry: 0,
      outage: 0,
      ownerSwitch: 1,
      auth: 0,
      cap429: 0,
      accessReset: 0,
      unmount: 0
    },
    ownerSwitchesToV2: 10,
    ownerSwitchesToV1: 1,
    ownerFlapCycles: 3,
    fallbackToV1ByReason: {
      watchdog: 1,
      auth: 0,
      capacity: 0,
      degraded: 0,
      unmanaged: 0
    },
    fallbackToPoll: 1,
    fallback413: 2,
    capabilityMissing: 0,
    recoveryProbeAttempts: 1,
    recoveryProbeSuccesses: 1,
    recoveryProbeFailures: 0,
    subscriptionPostsOk: 101,
    subscriptionPostsSuperseded: 12,
    subscriptionPosts409: 13,
    subscriptionPosts413: 14,
    subscriptionPosts429: 15,
    subscriptionPostsOther4xx: 16,
    subscriptionPosts5xx: 2,
    subscriptionPostsAborted: 18,
    subscriptionPostsNetworkError: 19,
    watchdogResends: 4,
    otherRealtimeHttpRequests: 50,
    http401: 1,
    http403: 0,
    http429: 2,
    http503: 1,
    otherRealtimeHttp5xx: 3,
    v2Snapshots: 10,
    v2SnapshotTopics: 80,
    v2SnapshotLegacy: 0,
    v1Snapshots: 1,
    topicChanges: 25,
    legacyFrames: 0,
    configFrames: 3,
    storeResets: 0,
    outOfOrder: 0,
    duplicates: 1,
    resyncs: 0,
    queryFamiliesInvalidated: 20,
    visibleRefetchesScheduled: 15,
    safetyReconciliations: 1,
    ...overrides
  };
}

function makeResponse(
  overrides: Partial<RealtimeBrowserMetricsResponse> = {}
): RealtimeBrowserMetricsResponse {
  const counters = overrides.totals?.counters ?? makeCounters();
  const histograms = overrides.totals?.histograms ?? {
    subscriptionGenerationLagMs: {
      count: 4,
      sumMs: 120,
      maxMs: 45,
      buckets: [0, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0]
    },
    eventTouchToReceiptMs: {
      count: 4,
      sumMs: 400,
      maxMs: 180,
      buckets: [0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 0, 0]
    },
    receiptToQuerySettledMs: {
      count: 4,
      sumMs: 600,
      maxMs: 240,
      buckets: [0, 0, 0, 0, 1, 3, 0, 0, 0, 0, 0, 0]
    },
    eventTouchToQuerySettledMs: {
      count: 4,
      sumMs: 1200,
      maxMs: 480,
      buckets: [0, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 0]
    }
  };
  const percentiles = overrides.totals?.percentiles ?? {
    subscriptionGenerationLagMs: { p50Ms: 25, p95Ms: 47.5 },
    eventTouchToReceiptMs: { p50Ms: 100, p95Ms: 235 },
    receiptToQuerySettledMs: { p50Ms: 150, p95Ms: 240 },
    eventTouchToQuerySettledMs: { p50Ms: 250, p95Ms: 475 }
  };

  return {
    filters: {
      range: '24h',
      portal: 'staff',
      roleBucket: 'all',
      authenticatedOnly: true,
      granularity: '15m'
    },
    from: '2026-11-26T00:00:00.000Z',
    to: '2026-11-27T00:00:00.000Z',
    authenticatedReports: 42,
    unauthenticatedReports: 5,
    realtimeIssueCount: 7,
    coverage: {
      firstBucketStart: '2026-11-26T00:00:00.000Z',
      lastBucketStart: '2026-11-27T00:00:00.000Z',
      observedDurationMs: 86_400_000
    },
    totals: {
      sampleReports: 42,
      counters,
      histograms,
      percentiles
    },
    readiness: {
      title: 'Browser Telemetry Readiness (Một phần Gate Promote — §11)',
      notice: 'Browser checks PASS ≠ đủ điều kiện promote `v2-primary`',
      browserChecksPass: false,
      browserFreshnessP95Ms: 475,
      subscriptionPosts413429Rate: 29 / 190,
      otherRealtimeHttp429Rate: 2 / 50,
      browserHttp5xx: 6,
      realtimeIssueCount: 7
    },
    series: [
      {
        bucketStart: '2026-11-26T12:00:00.000Z',
        sampleReports: 20,
        counters,
        histograms,
        percentiles
      },
      {
        bucketStart: '2026-11-26T18:00:00.000Z',
        sampleReports: 22,
        counters,
        histograms,
        percentiles
      }
    ],
    breakdown: [
      {
        releaseSha: 'c6957fb5dec9d8d56516369007ed0bb0e40d01a7',
        roleBucket: 'teacher',
        sampleReports: 30,
        counters,
        histograms,
        percentiles
      }
    ],
    ...overrides
  };
}

describe('RealtimeMetricsPage', () => {
  it('renders readiness subset warning, non-browser RB3 §11 checklist, 9 disjoint POST outcomes, ownerFlapCycles, and disjoint 5xx breakdown from backend contract', async () => {
    const payload = makeResponse({
      readiness: {
        title: 'Browser Telemetry Readiness (Một phần Gate Promote — §11)',
        notice: 'Browser checks PASS ≠ đủ điều kiện promote `v2-primary`',
        browserChecksPass: true,
        browserFreshnessP95Ms: 475,
        subscriptionPosts413429Rate: 0.0005,
        otherRealtimeHttp429Rate: 0.0002,
        browserHttp5xx: 6,
        realtimeIssueCount: 7
      }
    });

    globalThis.fetch = async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });

    render(<RealtimeMetricsPage session={baseSession} onUnauthorized={vi.fn()} />);

    expect(
      await screen.findByRole('heading', {
        name: 'Browser Telemetry Readiness (Một phần Gate Promote — §11)'
      })
    ).toBeInTheDocument();
    expect(
      screen.getByText('Browser checks PASS ≠ đủ điều kiện promote `v2-primary`')
    ).toBeInTheDocument();
    expect(screen.getByText('PASS (Phần Browser)')).toBeInTheDocument();

    // Non-browser RB3 §11 checklist must always be visible
    expect(screen.getByText(/Server Fence Lag p95 < 2,000 ms/i)).toBeInTheDocument();
    expect(screen.getByText(/499.*nginx/i)).toBeInTheDocument();
    expect(screen.getByText(/listenerHealthy/i)).toBeInTheDocument();
    expect(screen.getByText(/A04 smoke.*legacy control user/i)).toBeInTheDocument();
    expect(screen.getByText('uid:<authUid>')).toBeInTheDocument();

    // Disjoint 5xx total from backend (6 = 2 + 1 + 3) + REALTIME_* issue count
    expect(screen.getByTestId('browser-http-5xx-total')).toHaveTextContent('6');
    expect(screen.getByTestId('disjoint-5xx-breakdown')).toHaveTextContent(
      'subscriptionPosts5xx: 2'
    );
    expect(screen.getByTestId('disjoint-5xx-breakdown')).toHaveTextContent('http503: 1');
    expect(screen.getByTestId('disjoint-5xx-breakdown')).toHaveTextContent(
      'otherRealtimeHttp5xx: 3'
    );
    expect(screen.getByTestId('realtime-issue-count')).toHaveTextContent('7');

    // All 9 disjoint POST /subscriptions outcomes
    const outcomes = screen.getByTestId('post-outcomes-grid');
    for (const [key, value] of [
      ['Ok', '101'],
      ['Superseded', '12'],
      ['409', '13'],
      ['413', '14'],
      ['429', '15'],
      ['Other4xx', '16'],
      ['5xx', '2'],
      ['Aborted (proxy 499)', '18'],
      ['NetworkError', '19']
    ]) {
      expect(outcomes).toHaveTextContent(`${key}: ${value}`);
    }

    // Flap & SSE lifecycle
    expect(screen.getByTestId('owner-flap-cycles')).toHaveTextContent('3');
    expect(screen.getByText(/authenticatedReports: 42/i)).toBeInTheDocument();
    expect(screen.getByText(/unauthenticatedReports: 5/i)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Freshness p50\/p95/i })).toBeInTheDocument();
    const breakdownTable = screen.getByRole('table');
    expect(within(breakdownTable).getByText('c6957fb5dec9')).toBeInTheDocument();
    expect(within(breakdownTable).getByText('teacher')).toBeInTheDocument();
  });

  it('uses backend readiness values directly without recomputing from raw counters', async () => {
    const payload = makeResponse({
      readiness: {
        title: 'Browser Telemetry Readiness (Một phần Gate Promote — §11)',
        notice: 'Browser checks PASS ≠ đủ điều kiện promote `v2-primary`',
        browserChecksPass: false,
        browserFreshnessP95Ms: 1450,
        subscriptionPosts413429Rate: 0.012,
        otherRealtimeHttp429Rate: 0.004,
        browserHttp5xx: 99,
        realtimeIssueCount: 7
      }
    });

    globalThis.fetch = async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });

    render(<RealtimeMetricsPage session={baseSession} onUnauthorized={vi.fn()} />);

    expect(await screen.findByText('CHƯA ĐẠT (Phần Browser)')).toBeInTheDocument();
    expect(screen.getByTestId('browser-http-5xx-total')).toHaveTextContent('99');
    expect(screen.getByTestId('browser-freshness-p95')).toHaveTextContent('1,450 ms');
  });

  it('updates API query params when changing filters including authenticatedOnly and valid 40-hex release SHA', async () => {
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify(makeResponse()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const user = userEvent.setup();
    render(<RealtimeMetricsPage session={baseSession} onUnauthorized={vi.fn()} />);

    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1));
    expect(calls[0]).toBe(
      '/api/v1/monitoring/realtime-browser?range=24h&portal=staff&roleBucket=all&authenticatedOnly=true'
    );

    await user.selectOptions(screen.getByLabelText('Khoảng thời gian'), '7d');
    await user.selectOptions(screen.getByLabelText('Portal'), 'esp');
    await user.selectOptions(screen.getByLabelText('Role bucket'), 'teacher');
    await user.click(screen.getByLabelText('Chỉ tính authenticated_context = true'));

    const releaseSha = 'a'.repeat(40);
    await user.type(screen.getByLabelText('Release SHA (40 hex)'), releaseSha);

    await waitFor(() =>
      expect(calls.at(-1)).toBe(
        `/api/v1/monitoring/realtime-browser?range=7d&portal=esp&roleBucket=teacher&authenticatedOnly=false&release=${releaseSha}`
      )
    );
  });

  it('calls onUnauthorized when the API responds with 401', async () => {
    const onUnauthorized = vi.fn();
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 'AUTH_DENIED' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });

    render(<RealtimeMetricsPage session={baseSession} onUnauthorized={onUnauthorized} />);

    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });

  it('rejects non-40-hex release filter without issuing an invalid API call', async () => {
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify(makeResponse()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const user = userEvent.setup();
    render(<RealtimeMetricsPage session={baseSession} onUnauthorized={vi.fn()} />);

    await waitFor(() => expect(calls).toHaveLength(1));
    await user.type(screen.getByLabelText('Release SHA (40 hex)'), 'not-a-sha');
    expect(screen.getByText('Release SHA phải gồm đúng 40 ký tự hex thường.')).toBeInTheDocument();
    expect(calls).toHaveLength(1);
  });
});
