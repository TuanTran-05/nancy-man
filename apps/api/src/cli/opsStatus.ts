import type { OpsPrincipalRef } from '../../../../packages/contracts/src/opsPrincipal.js';
import { MonitoringClientV2 } from '../modules/monitoring/legacyMonitoringClient.js';
import type { TransactionalQueryDatabase } from '../runtime/poolDatabase.js';
import type { CliIo, OpsCommandHandler } from './ops.js';

/**
 * `edutrack-ops status` (OM-2B): what an operator can still learn over SSH when PM2 (the Platform
 * app) is down. It runs under the Ops UID, reads only the Ops PG and the loopback ops-web monitor,
 * and prints aggregates + safe codes: never a message, stack, context, URL or credential. Any
 * degraded source yields a stable degraded code and exit 2 instead of an empty-looking table.
 */
/** ISO-8601 UTC instant (same meaning as `IsoUtc` in opsLogs.ts, declared here: that file ships with OM-21). */
type IsoUtc = string;

export type OpsStatusOverview = {
  observedAt: IsoUtc;
  monitors: readonly { name: string; state: string }[];
};
export type OpsStatusIssue = { id: string; code: string; severity: string; lastSeenAt: IsoUtc };
export type OpsStatusNotifier = {
  lastDispatchedAt: IsoUtc | null;
  checkedAt: IsoUtc;
  cycleMs: number | null;
  owner: string | null;
  senderState: 'on' | 'off' | 'unknown';
};
export type OpsStatusResult = {
  overview: OpsStatusOverview | null;
  recentIssues: readonly OpsStatusIssue[];
  notifier: OpsStatusNotifier | null;
  degraded: readonly string[];
};

const CLI_PRINCIPAL: OpsPrincipalRef = {
  kind: 'ops_user',
  userId: 'edutrack-ops-cli',
  sessionId: 'cli'
};
const MAX_ISSUES = 10;
const DEFAULT_DEADLINE_MS = 5_000;
const MONITOR_NAME = /^[a-z][a-z0-9_]{0,31}$/u;
const MONITOR_STATES = new Set(['unknown', 'healthy', 'warning', 'critical']);
const ISSUE_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const ISSUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/u;
const ROUTE = /^\/[A-Za-z0-9_./-]{0,200}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const NOTIFIER_POLL_MS = /^[0-9]{1,4}$/u;
const NOTIFIER_POLL_DEFAULT_MS = 1_000;
const NOTIFIER_POLL_MIN_MS = 250;
const NOTIFIER_POLL_MAX_MS = 5_000;

export function readNotifierCycleMs(
  environment: Readonly<Record<string, string | undefined>> = process.env
): number | null {
  const configured = environment.OPS_NOTIFIER_POLL_MS;
  if (configured === undefined) return NOTIFIER_POLL_DEFAULT_MS;
  if (!NOTIFIER_POLL_MS.test(configured)) return null;
  const pollIntervalMs = Number(configured);
  if (pollIntervalMs < NOTIFIER_POLL_MIN_MS || pollIntervalMs > NOTIFIER_POLL_MAX_MS) return null;
  return pollIntervalMs;
}

const USAGE = [
  'usage: edutrack-ops status [--protocol]',
  '  status             Ops monitors and recent issues (aggregates and safe codes only)',
  '  status --protocol  internal monitoring protocol calls per day, route and version',
  'exit: 0 ok, 2 degraded or bad arguments'
];

type StatusDatabase = Pick<TransactionalQueryDatabase, 'query'>;
type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

class DeadlineError extends Error {}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DeadlineError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DeadlineError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function toIso(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectOverview(body: unknown): OpsStatusOverview | null {
  if (!isRecord(body) || !isRecord(body.latestByMonitor)) return null;
  const observedAt = toIso(body.collectedAt);
  if (!observedAt) return null;
  const monitors = Object.entries(body.latestByMonitor)
    .filter(([name]) => MONITOR_NAME.test(name))
    .map(([name, sample]) => {
      const level = isRecord(sample) ? sample.level : undefined;
      return {
        name,
        state: typeof level === 'string' && MONITOR_STATES.has(level) ? level : 'unknown'
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return monitors.length === 0 ? null : { observedAt, monitors };
}

function projectIssues(rows: readonly Record<string, unknown>[]): OpsStatusIssue[] {
  const issues: OpsStatusIssue[] = [];
  for (const row of rows) {
    const lastSeenAt = toIso(row.last_seen_at);
    if (typeof row.id !== 'string' || !ISSUE_ID.test(row.id) || !lastSeenAt) continue;
    issues.push({
      id: row.id,
      code: typeof row.code === 'string' && SAFE_CODE.test(row.code) ? row.code : 'unknown',
      severity:
        typeof row.severity === 'string' && ISSUE_SEVERITIES.has(row.severity)
          ? row.severity
          : 'unknown',
      lastSeenAt
    });
    if (issues.length === MAX_ISSUES) break;
  }
  return issues;
}

function projectNotifier(
  row: Record<string, unknown> | undefined,
  cycleMs: number | null
): OpsStatusNotifier {
  const checkedAt = toIso(row?.checked_at) ?? new Date().toISOString();
  const senderState: OpsStatusNotifier['senderState'] =
    row?.sender_enabled === true ? 'on' : row?.sender_enabled === false ? 'off' : 'unknown';
  const rawOwner = row?.owner;
  const owner =
    typeof rawOwner === 'string' && rawOwner.length > 0
      ? SAFE_CODE.test(rawOwner)
        ? rawOwner
        : 'unknown'
      : null;
  const lastDispatchedAt = owner === 'ops_notifier' ? toIso(row?.last_dispatched_at) : null;
  return { lastDispatchedAt, checkedAt, cycleMs, owner, senderState };
}

type MonitorAccess = {
  monitorOrigin: string;
  monitorHmac: string | null;
  fetchImpl?: FetchLike;
};

function monitoringClient(access: MonitorAccess): MonitoringClientV2 | null {
  if (!access.monitorHmac) return null;
  return new MonitoringClientV2({
    secret: access.monitorHmac,
    baseUrl: `${access.monitorOrigin.replace(/\/+$/u, '')}/`,
    ...(access.fetchImpl ? { fetchImpl: access.fetchImpl } : {})
  });
}

export async function readOpsStatus(
  input: MonitorAccess & {
    database: StatusDatabase;
    signal: AbortSignal;
    environment?: Readonly<Record<string, string | undefined>>;
  }
): Promise<OpsStatusResult> {
  const degraded: string[] = [];
  const note = (code: string) => {
    if (!degraded.includes(code)) degraded.push(code);
  };
  const fail = (error: unknown, code: string) =>
    note(error instanceof DeadlineError ? 'deadline_exceeded' : code);
  const cycleMs = readNotifierCycleMs(input.environment ?? process.env);
  if (cycleMs === null) note('notifier_config_invalid');

  const issuesPart = raceAbort(
    input.database.query<Record<string, unknown>>(
      `SELECT id::text AS id, COALESCE(error_code, source) AS code, severity, last_seen_at
         FROM error_issues
        WHERE status NOT IN ('resolved', 'ignored')
        ORDER BY last_seen_at DESC
        LIMIT ${MAX_ISSUES}`
    ),
    input.signal
  ).then(
    (result) => projectIssues(result.rows),
    (error: unknown) => {
      fail(error, 'database_unavailable');
      return [] as OpsStatusIssue[];
    }
  );

  const notifierPart = raceAbort(
    input.database.query<Record<string, unknown>>(
      `SELECT
         now() AS checked_at,
         (SELECT enabled FROM ops_feature_flags WHERE key = 'alert_sender_pg') AS sender_enabled,
         (SELECT owner FROM alert_sender_lease WHERE singleton = true) AS owner,
         (SELECT changed_at FROM alert_sender_lease WHERE singleton = true) AS last_dispatched_at`
    ),
    input.signal
  ).then(
    (result) => projectNotifier(result.rows[0], cycleMs),
    (error: unknown) => {
      fail(error, 'database_unavailable');
      return null;
    }
  );

  const client = monitoringClient(input);
  const overviewPart = (
    client
      ? raceAbort(client.getOverview(CLI_PRINCIPAL, { signal: input.signal }), input.signal).then(
          (body) => {
            const overview = projectOverview(body);
            if (!overview) note('overview_unavailable');
            return overview;
          }
        )
      : Promise.reject(new Error('NO_MONITOR_CREDENTIAL'))
  ).catch((error: unknown) => {
    fail(error, 'overview_unavailable');
    return null;
  });

  const [recentIssues, overview, notifier] = await Promise.all([
    issuesPart,
    overviewPart,
    notifierPart
  ]);
  return { overview, recentIssues, notifier, degraded };
}

type ProtocolRow = { day: string; route: string; version: 1 | 2; count: number };

export async function readProtocolStats(
  input: MonitorAccess & { signal: AbortSignal }
): Promise<{ rows: readonly ProtocolRow[]; degraded: readonly string[] }> {
  const client = monitoringClient(input);
  if (!client) return { rows: [], degraded: ['protocol_stats_unavailable'] };
  let body: unknown;
  try {
    body = await raceAbort(
      client.getProtocolStats(CLI_PRINCIPAL, { signal: input.signal }),
      input.signal
    );
  } catch (error) {
    return {
      rows: [],
      degraded: [
        error instanceof DeadlineError ? 'deadline_exceeded' : 'protocol_stats_unavailable'
      ]
    };
  }
  const rows = isRecord(body) && Array.isArray(body.rows) ? (body.rows as unknown[]) : null;
  if (!rows) return { rows: [], degraded: ['protocol_stats_malformed'] };
  if (rows.length === 0) return { rows: [], degraded: ['protocol_stats_empty'] };
  const totals = new Map<string, ProtocolRow>();
  for (const row of rows) {
    if (
      !isRecord(row) ||
      typeof row.day !== 'string' ||
      !DAY.test(row.day) ||
      typeof row.route !== 'string' ||
      !ROUTE.test(row.route) ||
      (row.version !== 1 && row.version !== 2) ||
      typeof row.count !== 'number' ||
      !Number.isSafeInteger(row.count) ||
      row.count < 0
    )
      return { rows: [], degraded: ['protocol_stats_malformed'] };
    const key = `${row.day}\n${row.route}\n${row.version}`;
    const existing = totals.get(key);
    if (existing) existing.count += row.count;
    else
      totals.set(key, { day: row.day, route: row.route, version: row.version, count: row.count });
  }
  return {
    rows: [...totals.values()].sort(
      (a, b) =>
        a.day.localeCompare(b.day) || a.route.localeCompare(b.route) || a.version - b.version
    ),
    degraded: []
  };
}

export type StatusRuntime = MonitorAccess & {
  database: StatusDatabase;
  environment?: Readonly<Record<string, string | undefined>>;
  close(): Promise<void>;
};
export type StatusDeps = {
  build(): Promise<StatusRuntime>;
  deadlineMs?: number;
  /** Upper bound for runtime.close(); a hung pool.end() must not keep the CLI alive. */
  closeTimeoutMs?: number;
};

const DEFAULT_CLOSE_TIMEOUT_MS = 1_000;

/** Pool limits for the status runtime: every connect/query wait is bounded below the 5s deadline. */
export const STATUS_POOL_OPTIONS = {
  max: 2,
  connectionTimeoutMillis: 3_000,
  query_timeout: 4_000,
  statement_timeout: 4_000
} as const;

async function closeWithin(runtime: StatusRuntime | undefined, ms: number): Promise<void> {
  if (!runtime) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => runtime.close()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      })
    ]);
  } catch {
    // Closing must never replace the already-decided exit code or print connection detail.
  } finally {
    clearTimeout(timer);
  }
}

export async function runStatusCommand(
  args: readonly string[],
  io: CliIo,
  deps: StatusDeps
): Promise<number> {
  const [first, ...extra] = args;
  if (first === '--help' || first === '-h') {
    if (extra.length > 0) {
      for (const line of USAGE) io.stderr(line);
      return 2;
    }
    for (const line of USAGE) io.stdout(line);
    return 0;
  }
  const protocol = first === '--protocol';
  if (args.length > 1 || (args.length === 1 && !protocol)) {
    for (const line of USAGE) io.stderr(line);
    return 2;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.deadlineMs ?? DEFAULT_DEADLINE_MS);
  let runtime: StatusRuntime | undefined;
  try {
    try {
      runtime = await raceAbort(deps.build(), controller.signal);
    } catch (error) {
      io.stdout(
        `degraded: ${error instanceof DeadlineError ? 'deadline_exceeded' : 'runtime_unavailable'}`
      );
      return 2;
    }
    if (protocol) {
      const stats = await readProtocolStats({ ...runtime, signal: controller.signal });
      for (const row of stats.rows)
        io.stdout(`${row.day} ${row.route} v${row.version} ${row.count}`);
      for (const code of stats.degraded) io.stdout(`degraded: ${code}`);
      return stats.degraded.length === 0 ? 0 : 2;
    }
    const status = await readOpsStatus({ ...runtime, signal: controller.signal });
    if (status.overview) {
      io.stdout(`overview observed ${status.overview.observedAt}`);
      for (const monitor of status.overview.monitors)
        io.stdout(`monitor ${monitor.name}: ${monitor.state}`);
    }
    if (status.notifier) {
      io.stdout(
        `notifier dispatch ${status.notifier.lastDispatchedAt ?? 'none'} cycle_ms ${status.notifier.cycleMs ?? 'invalid'} checked ${status.notifier.checkedAt} owner ${status.notifier.owner ?? 'none'} sender ${status.notifier.senderState}`
      );
    }
    io.stdout(`recent issues: ${status.recentIssues.length}`);
    for (const issue of status.recentIssues)
      io.stdout(`issue ${issue.id} ${issue.severity} ${issue.code} ${issue.lastSeenAt}`);
    for (const code of status.degraded) io.stdout(`degraded: ${code}`);
    return status.degraded.length === 0 ? 0 : 2;
  } finally {
    clearTimeout(timer);
    await closeWithin(runtime, deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
  }
}

export function registerDefaultStatusCommand(
  register: (name: string, handler: OpsCommandHandler) => void
): void {
  register('status', async (args, io) => {
    // Lazy: building the runtime reads credentials and opens the pool only when the command runs.
    const { buildDefaultStatusRuntime } = await import('./cliRuntime.js');
    return runStatusCommand(args, io, { build: buildDefaultStatusRuntime });
  });
}
