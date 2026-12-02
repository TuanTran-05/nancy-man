import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getRealtimeBrowserMetrics,
  type RealtimeBrowserMetricsFilters,
  type RealtimeBrowserMetricsQuery,
  type RealtimeBrowserMetricsResponse,
  type RealtimeMetricsRoleBucket,
  type SessionInfo
} from '../api.js';
import { captureBrowserException } from '../telemetry/runtimeTelemetry.js';

const roleOptions: Array<'all' | RealtimeMetricsRoleBucket> = [
  'all',
  'admin',
  'teacher',
  'accounting',
  'office',
  'parent',
  'student',
  'anonymous',
  'other'
];

const releaseShaPattern = /^[a-f0-9]{40}$/u;

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'Chưa có';
  return `${Math.round(value).toLocaleString('en-US')} ms`;
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '0.000%';
  return `${(value * 100).toFixed(3)}%`;
}

function formatDurationHours(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0 giờ';
  return `${(ms / 3_600_000).toFixed(1)} giờ`;
}

function buildFreshnessSvgSegments(
  series: RealtimeBrowserMetricsResponse['series'],
  metric: 'p50Ms' | 'p95Ms',
  width = 600,
  height = 120
): string {
  const points = series
    .map((point, index) => ({
      index,
      value: point.percentiles.eventTouchToQuerySettledMs[metric]
    }))
    .filter(
      (item): item is { index: number; value: number } =>
        item.value !== null && Number.isFinite(item.value)
    );

  if (points.length === 0) return '';
  const maxValue = Math.max(1_000, ...points.map((point) => point.value));
  const denom = Math.max(1, series.length - 1);
  return points
    .map(({ index, value }) => {
      const x = series.length === 1 ? width / 2 : (index / denom) * width;
      const y = height - (value / maxValue) * height + 20;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

export function RealtimeMetricsPage({
  session,
  onUnauthorized
}: {
  session: SessionInfo;
  onUnauthorized: () => void;
}) {
  const [range, setRange] = useState<RealtimeBrowserMetricsFilters['range']>('24h');
  const [portal, setPortal] = useState<RealtimeBrowserMetricsFilters['portal']>('staff');
  const [roleBucket, setRoleBucket] = useState<RealtimeBrowserMetricsFilters['roleBucket']>('all');
  const [authenticatedOnly, setAuthenticatedOnly] = useState<boolean>(true);
  const [releaseInput, setReleaseInput] = useState<string>('');
  const [data, setData] = useState<RealtimeBrowserMetricsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const latestRequestIdRef = useRef(0);
  const activeAbortControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      latestRequestIdRef.current += 1;
      activeAbortControllerRef.current?.abort();
      activeAbortControllerRef.current = null;
    };
  }, []);

  const trimmedRelease = releaseInput.trim().toLowerCase();
  const releaseValid = trimmedRelease === '' || releaseShaPattern.test(trimmedRelease);

  const cancelActiveRequest = useCallback(() => {
    latestRequestIdRef.current += 1;
    activeAbortControllerRef.current?.abort();
    activeAbortControllerRef.current = null;
  }, []);

  const refresh = useCallback(async () => {
    if (!releaseValid) {
      cancelActiveRequest();
      setLoading(false);
      return;
    }

    cancelActiveRequest();
    const controller = new AbortController();
    activeAbortControllerRef.current = controller;
    const requestId = latestRequestIdRef.current;

    setLoading(true);
    setErrorMessage(null);
    const query: RealtimeBrowserMetricsQuery = {
      range,
      portal,
      roleBucket,
      authenticatedOnly,
      ...(trimmedRelease ? { release: trimmedRelease } : {})
    };
    try {
      const response = await getRealtimeBrowserMetrics(query, { signal: controller.signal });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== latestRequestIdRef.current
      ) {
        return;
      }
      setData(response);
    } catch (error) {
      void captureBrowserException(error, {
        code: 'UNHANDLED_BROWSER_EXCEPTION',
        source: 'browser',
        route: () => globalThis.location?.pathname
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== latestRequestIdRef.current
      ) {
        return;
      }
      const status = (error as { status?: number }).status;
      if (
        status === 401 ||
        String(error).includes('401') ||
        String(error).includes('AUTH_DENIED')
      ) {
        onUnauthorized();
        return;
      }
      setErrorMessage('Không thể tải số liệu realtime browser.');
    } finally {
      if (mountedRef.current && requestId === latestRequestIdRef.current) {
        if (activeAbortControllerRef.current === controller) {
          activeAbortControllerRef.current = null;
        }
        setLoading(false);
      }
    }
  }, [
    authenticatedOnly,
    cancelActiveRequest,
    onUnauthorized,
    portal,
    range,
    releaseValid,
    roleBucket,
    trimmedRelease
  ]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 30_000);
    return () => {
      window.clearInterval(timer);
      cancelActiveRequest();
    };
  }, [cancelActiveRequest, refresh]);

  const counters = data?.totals.counters;
  const percentiles = data?.totals.percentiles;
  const p50Points = data ? buildFreshnessSvgSegments(data.series, 'p50Ms') : '';
  const p95Points = data ? buildFreshnessSvgSegments(data.series, 'p95Ms') : '';

  return (
    <div className="realtime-page" data-role={session.role ?? 'unknown'}>
      <section className="panel realtime-header-panel">
        <div className="status-banner">
          <div>
            <h2>Realtime Browser Metrics</h2>
            <p className="muted">
              Theo dõi freshness, tỷ lệ lỗi và vòng đời stream từ trình duyệt (chỉ đọc).
            </p>
          </div>
          <button type="button" onClick={() => void refresh()} disabled={loading || !releaseValid}>
            {loading ? 'Đang tải…' : 'Làm mới'}
          </button>
        </div>

        <div className="variables-filters realtime-filters">
          <label>
            <span>Khoảng thời gian</span>
            <select
              value={range}
              onChange={(event) =>
                setRange(event.target.value as RealtimeBrowserMetricsFilters['range'])
              }
            >
              <option value="1h">1h</option>
              <option value="6h">6h</option>
              <option value="24h">24h</option>
              <option value="7d">7d</option>
              <option value="30d">30d</option>
            </select>
          </label>

          <label>
            <span>Portal</span>
            <select
              value={portal}
              onChange={(event) =>
                setPortal(event.target.value as RealtimeBrowserMetricsFilters['portal'])
              }
            >
              <option value="staff">staff</option>
              <option value="esp">esp</option>
              <option value="all">all</option>
            </select>
          </label>

          <label>
            <span>Role bucket</span>
            <select
              value={roleBucket}
              onChange={(event) =>
                setRoleBucket(event.target.value as RealtimeBrowserMetricsFilters['roleBucket'])
              }
            >
              {roleOptions.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>Release SHA (40 hex)</span>
            <input
              type="text"
              placeholder="Để trống = tất cả release"
              value={releaseInput}
              onChange={(event) => setReleaseInput(event.target.value)}
            />
          </label>

          <label className="realtime-checkbox">
            <input
              type="checkbox"
              checked={authenticatedOnly}
              onChange={(event) => setAuthenticatedOnly(event.target.checked)}
            />
            <span>Chỉ tính authenticated_context = true</span>
          </label>
        </div>
        {!releaseValid ? (
          <p className="error-text">Release SHA phải gồm đúng 40 ký tự hex thường.</p>
        ) : null}
        {errorMessage ? <p className="error-text">{errorMessage}</p> : null}
      </section>

      {!data ? (
        <p className="loading-panel">
          {loading ? 'Đang tải số liệu realtime…' : 'Chưa có dữ liệu.'}
        </p>
      ) : (
        <>
          <section className="panel realtime-readiness-panel">
            <div className="status-banner">
              <h3>{data.readiness.title}</h3>
              <span className={data.readiness.browserChecksPass ? 'badge-pass' : 'badge-fail'}>
                {data.readiness.browserChecksPass
                  ? 'PASS (Phần Browser)'
                  : 'CHƯA ĐẠT (Phần Browser)'}
              </span>
            </div>
            <p className="realtime-warning-banner" role="alert">
              {data.readiness.notice}
            </p>

            <div className="realtime-summary-grid">
              <article className="realtime-metric-card">
                <span className="muted">Freshness (commit → UI) p95</span>
                <strong data-testid="browser-freshness-p95">
                  {formatMs(data.readiness.browserFreshnessP95Ms)}
                </strong>
                <span className="muted">Ngưỡng ≤ 1,000 ms</span>
              </article>

              <article className="realtime-metric-card">
                <span className="muted">Tỷ lệ 413/429 POST /subscriptions</span>
                <strong>{formatPercent(data.readiness.subscriptionPosts413429Rate)}</strong>
                <span className="muted">
                  Ngưỡng &lt; 0.1% (không cộng fallback413: {counters?.fallback413 ?? 0})
                </span>
              </article>

              <article className="realtime-metric-card">
                <span className="muted">Tỷ lệ 429 fetch realtime khác</span>
                <strong>{formatPercent(data.readiness.otherRealtimeHttp429Rate)}</strong>
                <span className="muted">
                  Ngưỡng &lt; 0.1% trên {counters?.otherRealtimeHttpRequests ?? 0} request
                </span>
              </article>

              <article className="realtime-metric-card">
                <span className="muted">Lỗi 5xx realtime phía browser (disjoint)</span>
                <strong data-testid="browser-http-5xx-total">
                  {data.readiness.browserHttp5xx}
                </strong>
                <span className="muted" data-testid="disjoint-5xx-breakdown">
                  subscriptionPosts5xx: {counters?.subscriptionPosts5xx ?? 0} · http503:{' '}
                  {counters?.http503 ?? 0} · otherRealtimeHttp5xx:{' '}
                  {counters?.otherRealtimeHttp5xx ?? 0}
                </span>
              </article>

              <article className="realtime-metric-card">
                <span className="muted">Sự cố REALTIME_* (error_issues)</span>
                <strong data-testid="realtime-issue-count">
                  {data.readiness.realtimeIssueCount}
                </strong>
                <span className="muted">
                  authenticatedReports: {data.authenticatedReports} · unauthenticatedReports:{' '}
                  {data.unauthenticatedReports}
                </span>
              </article>

              <article className="realtime-metric-card">
                <span className="muted">Độ phủ mẫu</span>
                <strong>{formatDurationHours(data.coverage.observedDurationMs)}</strong>
                <span className="muted">
                  Ngưỡng ≥ 24 giờ · Mẫu trong lọc: {data.totals.sampleReports}
                </span>
              </article>
            </div>

            <div className="realtime-checklist">
              <h4>Điều kiện RB3 §7 / §11 / §13.7 KHÔNG đo được từ browser (bắt buộc kiểm kèm)</h4>
              <ul>
                <li>
                  Server Fence Lag p95 &lt; 2,000 ms &amp; PG pool saturation trên{' '}
                  <code>/api/v1/realtime/diagnostics</code>.
                </li>
                <li>
                  Tỷ lệ 413/429 server-side (&lt; 0.1%) và 499 trên access log nginx (EventSource
                  không expose HTTP status khi lỗi).
                </li>
                <li>
                  Sức khỏe server nội bộ: <code>listenerHealthy</code>, <code>triggerCatalog</code>,
                  không lặp <code>stageMismatch409*</code> hoặc lỗi <code>access-reset</code>.
                </li>
                <li>
                  A04 smoke + legacy control user nhận qua v1 + phạm vi cohort{' '}
                  <code>uid:&lt;authUid&gt;</code> + xác nhận Go/No-Go của release owner &amp; user.
                </li>
              </ul>
            </div>
          </section>

          <section className="panel">
            <h3>Freshness p50 / p95 theo thời gian (commit → UI)</h3>
            <p className="muted">
              eventTouchToQuerySettledMs p50:{' '}
              {formatMs(percentiles?.eventTouchToQuerySettledMs.p50Ms ?? null)} · p95:{' '}
              {formatMs(percentiles?.eventTouchToQuerySettledMs.p95Ms ?? null)} ·
              eventTouchToReceiptMs p95:{' '}
              {formatMs(percentiles?.eventTouchToReceiptMs.p95Ms ?? null)} · receiptToQuerySettledMs
              p95: {formatMs(percentiles?.receiptToQuerySettledMs.p95Ms ?? null)}
            </p>
            {data.series.length > 0 && (p50Points || p95Points) ? (
              <svg
                className="infra-chart-svg"
                viewBox="0 0 600 160"
                role="img"
                aria-label="Freshness p50/p95 theo thời gian"
              >
                <title>Freshness p50/p95 theo thời gian</title>
                <line x1="0" y1="20" x2="600" y2="20" className="chart-grid-line" />
                <line x1="0" y1="80" x2="600" y2="80" className="chart-grid-line" />
                <line x1="0" y1="140" x2="600" y2="140" className="chart-grid-line" />
                {p50Points ? (
                  <polyline
                    points={p50Points}
                    fill="none"
                    stroke="#67e8f9"
                    strokeWidth="2.5"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
                {p95Points ? (
                  <polyline
                    points={p95Points}
                    fill="none"
                    stroke="#f59e0b"
                    strokeWidth="3"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
              </svg>
            ) : (
              <p className="infra-empty">Chưa có bucket series trong khoảng đã chọn.</p>
            )}
          </section>

          <section className="panel">
            <h3>9 Disjoint Outcomes của POST /api/v2/realtime/subscriptions &amp; Fetch khác</h3>
            <div className="realtime-summary-grid" data-testid="post-outcomes-grid">
              <div className="realtime-kv">Ok: {counters?.subscriptionPostsOk ?? 0}</div>
              <div className="realtime-kv">
                Superseded: {counters?.subscriptionPostsSuperseded ?? 0}
              </div>
              <div className="realtime-kv">409: {counters?.subscriptionPosts409 ?? 0}</div>
              <div className="realtime-kv">413: {counters?.subscriptionPosts413 ?? 0}</div>
              <div className="realtime-kv">429: {counters?.subscriptionPosts429 ?? 0}</div>
              <div className="realtime-kv">
                Other4xx: {counters?.subscriptionPostsOther4xx ?? 0}
              </div>
              <div className="realtime-kv">5xx: {counters?.subscriptionPosts5xx ?? 0}</div>
              <div className="realtime-kv">
                Aborted (proxy 499): {counters?.subscriptionPostsAborted ?? 0}
              </div>
              <div className="realtime-kv">
                NetworkError: {counters?.subscriptionPostsNetworkError ?? 0}
              </div>
            </div>
            <p className="muted">
              watchdogResends: {counters?.watchdogResends ?? 0} · subscriptionGenerationLagMs p95:{' '}
              {formatMs(percentiles?.subscriptionGenerationLagMs.p95Ms ?? null)} ·
              otherRealtimeHttpRequests: {counters?.otherRealtimeHttpRequests ?? 0} · http401:{' '}
              {counters?.http401 ?? 0} · http403: {counters?.http403 ?? 0} · http429:{' '}
              {counters?.http429 ?? 0} · http503: {counters?.http503 ?? 0} · otherRealtimeHttp5xx:{' '}
              {counters?.otherRealtimeHttp5xx ?? 0}
            </p>
          </section>

          <section className="panel">
            <h3>Vòng đời SSE Stream, Flap &amp; Fallback</h3>
            <div className="realtime-summary-grid">
              <article className="realtime-metric-card">
                <span className="muted">ownerFlapCycles (v2 → v1 → v2 ≤ 60s)</span>
                <strong data-testid="owner-flap-cycles">{counters?.ownerFlapCycles ?? 0}</strong>
                <span className="muted">
                  ToV2: {counters?.ownerSwitchesToV2 ?? 0} · ToV1:{' '}
                  {counters?.ownerSwitchesToV1 ?? 0}
                </span>
              </article>
              <article className="realtime-metric-card">
                <span className="muted">SSE v2 Stream</span>
                <strong>
                  Opens {counters?.v2StreamOpens ?? 0} / Closes {counters?.v2StreamCloses ?? 0}
                </strong>
                <span className="muted">
                  Reconnects: {counters?.v2StreamReconnects ?? 0} · v1 Opens/Closes:{' '}
                  {counters?.v1StreamOpens ?? 0}/{counters?.v1StreamCloses ?? 0}
                </span>
              </article>
              <article className="realtime-metric-card">
                <span className="muted">Fallback &amp; Recovery</span>
                <strong>fallbackToPoll: {counters?.fallbackToPoll ?? 0}</strong>
                <span className="muted">
                  watchdog: {counters?.fallbackToV1ByReason.watchdog ?? 0} · auth:{' '}
                  {counters?.fallbackToV1ByReason.auth ?? 0} · capacity:{' '}
                  {counters?.fallbackToV1ByReason.capacity ?? 0} · degraded:{' '}
                  {counters?.fallbackToV1ByReason.degraded ?? 0} · unmanaged:{' '}
                  {counters?.fallbackToV1ByReason.unmanaged ?? 0}
                </span>
              </article>
            </div>
            <p className="muted">
              v2CloseByReason — normal: {counters?.v2CloseByReason.normal ?? 0}, error:{' '}
              {counters?.v2CloseByReason.error ?? 0}, leaseExpiry:{' '}
              {counters?.v2CloseByReason.leaseExpiry ?? 0}, outage:{' '}
              {counters?.v2CloseByReason.outage ?? 0}, ownerSwitch:{' '}
              {counters?.v2CloseByReason.ownerSwitch ?? 0}, auth:{' '}
              {counters?.v2CloseByReason.auth ?? 0}, cap429: {counters?.v2CloseByReason.cap429 ?? 0}
              , accessReset: {counters?.v2CloseByReason.accessReset ?? 0}, unmount:{' '}
              {counters?.v2CloseByReason.unmount ?? 0}
            </p>
          </section>

          <section className="panel">
            <h3>Breakdown theo Release &amp; Role Bucket</h3>
            {data.breakdown.length === 0 ? (
              <p className="muted">Chưa có bản ghi breakdown trong khoảng lọc.</p>
            ) : (
              <div className="realtime-table-wrap">
                <table className="realtime-table">
                  <thead>
                    <tr>
                      <th>Release</th>
                      <th>Role</th>
                      <th>Reports</th>
                      <th>Freshness p50 / p95</th>
                      <th>Flap</th>
                      <th>POST Ok / 413 / 429 / Aborted</th>
                      <th>5xx (POST / 503 / Other)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.breakdown.map((row) => (
                      <tr key={`${row.releaseSha}-${row.roleBucket}`}>
                        <td>
                          <code>{row.releaseSha.slice(0, 12)}</code>
                        </td>
                        <td>{row.roleBucket}</td>
                        <td>{row.sampleReports}</td>
                        <td>
                          {formatMs(row.percentiles.eventTouchToQuerySettledMs.p50Ms)} /{' '}
                          {formatMs(row.percentiles.eventTouchToQuerySettledMs.p95Ms)}
                        </td>
                        <td>{row.counters.ownerFlapCycles}</td>
                        <td>
                          {row.counters.subscriptionPostsOk} / {row.counters.subscriptionPosts413} /{' '}
                          {row.counters.subscriptionPosts429} /{' '}
                          {row.counters.subscriptionPostsAborted}
                        </td>
                        <td>
                          {row.counters.subscriptionPosts5xx} / {row.counters.http503} /{' '}
                          {row.counters.otherRealtimeHttp5xx}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
