import { createServer, type Server } from 'node:net';

import { describe, expect, it, vi } from 'vitest';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import { createPoolDatabase } from '../runtime/poolDatabase.js';
import {
  readOpsStatus,
  registerDefaultStatusCommand,
  runStatusCommand,
  STATUS_POOL_OPTIONS
} from './opsStatus.js';
import { runOpsCli } from './ops.js';

const SECRET = 'fixture-secret-9f3b-do-not-print';
const DB_URL = `postgres://ops:${SECRET}@127.0.0.1:5432/edutrack_ops`;
const NOW = '2026-11-20T03:00:00.000Z';

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    text: () => [...out, ...err].join('\n'),
    io: { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) }
  };
}

type Row = { id: string; code: string | null; severity: string; last_seen_at: Date | string };
const issueRow = (n: number, extra: Partial<Row> = {}): Row => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  code: 'ECONNRESET',
  severity: 'high',
  last_seen_at: new Date(Date.parse(NOW) - n * 60_000),
  ...extra
});

function fakeDatabase(rows: Row[] | Error | 'hang') {
  const query = vi.fn(async () => {
    if (rows === 'hang') return new Promise(() => undefined) as never;
    if (rows instanceof Error) throw rows;
    return { rows } as never;
  });
  return { query, transaction: vi.fn() } as unknown as Parameters<
    typeof readOpsStatus
  >[0]['database'] & {
    query: typeof query;
  };
}

const overviewBody = {
  collectedAt: NOW,
  latestByMonitor: {
    collector: {
      monitor: 'collector',
      level: 'healthy',
      observedAt: NOW,
      details: { dsn: DB_URL },
      errorCode: null
    },
    postgres: {
      monitor: 'postgres',
      level: 'critical',
      observedAt: NOW,
      details: { note: SECRET },
      errorCode: DB_URL
    },
    'bad name!': { level: 'healthy' }
  },
  openIncidents: [{ safeSummary: SECRET }],
  recentDeliveries: []
};

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL, init?: RequestInit) =>
    handler(String(input), init ?? {})
  );
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function deps(options: {
  database?: ReturnType<typeof fakeDatabase>;
  fetchImpl?: ReturnType<typeof fakeFetch>;
  hmac?: string | null;
  deadlineMs?: number;
}) {
  const close = vi.fn(async () => undefined);
  return {
    close,
    deps: {
      build: async () => ({
        database: options.database ?? fakeDatabase([]),
        monitorHmac: options.hmac === undefined ? 'monitor-hmac-fixture' : options.hmac,
        monitorOrigin: 'http://127.0.0.1:3101',
        fetchImpl: options.fetchImpl,
        close
      }),
      deadlineMs: options.deadlineMs ?? 5_000
    }
  };
}

describe('readOpsStatus', () => {
  it('projects overview monitors and at most 10 recent issues, dropping unsafe codes', async () => {
    const database = fakeDatabase(
      Array.from({ length: 14 }, (_, n) => issueRow(n, n === 0 ? { code: DB_URL } : {}))
    );
    const fetchImpl = fakeFetch(() => json(overviewBody));
    const status = await readOpsStatus({
      database,
      monitorOrigin: 'http://127.0.0.1:3101',
      monitorHmac: 'h',
      fetchImpl,
      signal: new AbortController().signal
    });
    expect(status.degraded).toEqual([]);
    expect(status.overview).toEqual({
      observedAt: NOW,
      monitors: [
        { name: 'collector', state: 'healthy' },
        { name: 'postgres', state: 'critical' }
      ]
    });
    expect(status.recentIssues).toHaveLength(10);
    const flatSql = String(database.query.mock.calls[0]![0]).replace(/\s+/gu, ' ');
    expect(flatSql).toContain("WHERE status NOT IN ('resolved', 'ignored')");
    expect(flatSql).toContain('ORDER BY last_seen_at DESC');
    expect(flatSql).toMatch(/LIMIT 10$/u);
    expect(status.recentIssues[0]).toEqual({
      id: issueRow(0).id,
      code: 'unknown',
      severity: 'high',
      lastSeenAt: NOW
    });
    expect(JSON.stringify(status)).not.toContain(SECRET);
    const sql = String(database.query.mock.calls[0]![0]);
    expect(sql).toMatch(/LIMIT 10/u);
    expect(sql).not.toMatch(/message|stack|context|metadata/iu);
  });

  it('projects notifier dispatch freshness from alert_sender_lease and configured poll interval', async () => {
    const dispatchedAt = '2026-11-20T02:59:59.500Z';
    const checkedAt = NOW;
    const database = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('alert_sender_lease')) {
          return {
            rows: [
              {
                checked_at: new Date(checkedAt),
                sender_enabled: true,
                owner: 'ops_notifier',
                last_dispatched_at: new Date(dispatchedAt)
              }
            ]
          } as never;
        }
        return { rows: [] } as never;
      }),
      transaction: vi.fn()
    } as unknown as Parameters<typeof readOpsStatus>[0]['database'];
    const c = io();
    const code = await runStatusCommand([], c.io, {
      build: async () => ({
        database,
        monitorHmac: 'monitor-hmac-fixture',
        monitorOrigin: 'http://127.0.0.1:3101',
        fetchImpl: fakeFetch(() => json(overviewBody)),
        environment: { OPS_NOTIFIER_POLL_MS: '1500' },
        close: vi.fn(async () => undefined)
      }),
      deadlineMs: 5_000
    });
    expect(code).toBe(0);
    expect(c.text()).toContain(
      `notifier dispatch ${dispatchedAt} cycle_ms 1500 checked ${checkedAt} owner ops_notifier sender on`
    );
  });

  it('sanitizes unsafe lease owner strings and reports missing dispatch without leaking secrets', async () => {
    const database = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('alert_sender_lease')) {
          return {
            rows: [
              {
                checked_at: new Date(NOW),
                sender_enabled: false,
                owner: DB_URL,
                last_dispatched_at: new Date(NOW)
              }
            ]
          } as never;
        }
        return { rows: [] } as never;
      }),
      transaction: vi.fn()
    } as unknown as Parameters<typeof readOpsStatus>[0]['database'];
    const c = io();
    const code = await runStatusCommand([], c.io, {
      build: async () => ({
        database,
        monitorHmac: 'monitor-hmac-fixture',
        monitorOrigin: 'http://127.0.0.1:3101',
        fetchImpl: fakeFetch(() => json(overviewBody)),
        environment: {},
        close: vi.fn(async () => undefined)
      }),
      deadlineMs: 5_000
    });
    expect(code).toBe(0);
    expect(c.text()).toContain(
      `notifier dispatch none cycle_ms 1000 checked ${NOW} owner unknown sender off`
    );
    expect(c.text()).not.toContain(SECRET);
  });

  it('exits 2 with degraded notifier_config_invalid when OPS_NOTIFIER_POLL_MS is out of bounds', async () => {
    const c = io();
    const code = await runStatusCommand([], c.io, {
      build: async () => ({
        database: fakeDatabase([]),
        monitorHmac: 'monitor-hmac-fixture',
        monitorOrigin: 'http://127.0.0.1:3101',
        fetchImpl: fakeFetch(() => json(overviewBody)),
        environment: { OPS_NOTIFIER_POLL_MS: '999999' },
        close: vi.fn(async () => undefined)
      }),
      deadlineMs: 5_000
    });
    expect(code).toBe(2);
    expect(c.text()).toContain('degraded: notifier_config_invalid');
    expect(c.text()).not.toContain('999999');
  });
});

describe('edutrack-ops status', () => {
  it('statusWhenPlatformDownStillShowsSanitizedOps', async () => {
    const c = io();
    const d = deps({
      database: fakeDatabase([
        issueRow(1),
        issueRow(2, { severity: 'critical', code: 'DB_TIMEOUT' })
      ]),
      fetchImpl: fakeFetch(() => json(overviewBody))
    });
    expect(await runStatusCommand([], c.io, d.deps)).toBe(0);
    expect(c.text()).toContain('collector');
    expect(c.text()).toContain('postgres');
    expect(c.text()).toContain('DB_TIMEOUT');
    expect(c.text()).not.toContain(SECRET);
    expect(c.text()).not.toContain('postgres://');
    expect(d.close).toHaveBeenCalledOnce();
  });

  it('sends one signed v2 loopback overview request as an ops_user principal', async () => {
    const c = io();
    const fetchImpl = fakeFetch(() => json(overviewBody));
    await runStatusCommand([], c.io, deps({ fetchImpl }).deps);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:3101/internal/v1/monitoring/overview');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-ops-principal')).toBe('ops_user:edutrack-ops-cli');
    expect(headers.get('x-ops-internal-signature')).toMatch(/^v2=/u);
  });

  it('DB down exits 2 with a degraded code and never prints the error text', async () => {
    const c = io();
    const d = deps({
      database: fakeDatabase(new Error(`connect ECONNREFUSED ${DB_URL}`)),
      fetchImpl: fakeFetch(() => json(overviewBody))
    });
    expect(await runStatusCommand([], c.io, d.deps)).toBe(2);
    expect(c.text()).toContain('degraded: database_unavailable');
    expect(c.text()).toContain('collector'); // overview still projected
    expect(c.text()).not.toContain(SECRET);
  });

  it('ops-web unreachable keeps the issues and exits 2 with overview_unavailable', async () => {
    const c = io();
    const d = deps({
      database: fakeDatabase([issueRow(1)]),
      fetchImpl: fakeFetch(() => {
        throw new Error(`ECONNREFUSED ${SECRET}`);
      })
    });
    expect(await runStatusCommand([], c.io, d.deps)).toBe(2);
    expect(c.text()).toContain('degraded: overview_unavailable');
    expect(c.text()).toContain('ECONNRESET');
    expect(c.text()).not.toContain(SECRET);
  });

  it('a missing monitor credential or a malformed overview is degraded, not an empty table', async () => {
    const noKey = io();
    expect(await runStatusCommand([], noKey.io, deps({ hmac: null }).deps)).toBe(2);
    expect(noKey.text()).toContain('overview_unavailable');
    const bad = io();
    expect(
      await runStatusCommand(
        [],
        bad.io,
        deps({ fetchImpl: fakeFetch(() => json({ nope: true })) }).deps
      )
    ).toBe(2);
    expect(bad.text()).toContain('overview_unavailable');
    const empty = io();
    expect(
      await runStatusCommand(
        [],
        empty.io,
        deps({ fetchImpl: fakeFetch(() => json({ collectedAt: null, latestByMonitor: {} })) }).deps
      )
    ).toBe(2);
    expect(empty.text()).toContain('overview_unavailable');
  });

  it('enforces the 5 second deadline across a hanging database', async () => {
    const c = io();
    const d = deps({
      database: fakeDatabase('hang'),
      fetchImpl: fakeFetch(() => json(overviewBody)),
      deadlineMs: 30
    });
    expect(await runStatusCommand([], c.io, d.deps)).toBe(2);
    expect(c.text()).toContain('deadline_exceeded');
    expect(c.text()).toContain('collector');
  });

  it('does not hang on a close() that never settles (deadline still ends the command)', async () => {
    const c = io();
    const d = deps({ fetchImpl: fakeFetch(() => json(overviewBody)), deadlineMs: 30 });
    d.close.mockImplementation(() => new Promise<void>(() => undefined));
    const started = Date.now();
    const code = await runStatusCommand([], c.io, { ...d.deps, closeTimeoutMs: 50 });
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(d.close).toHaveBeenCalledTimes(1);
  });

  it('ends within the deadline against a real pool talking to a silent TCP server', async () => {
    const sockets: import('node:net').Socket[] = [];
    const server: Server = createServer((socket) => {
      sockets.push(socket); // accept, never answer
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const c = io();
      const code = await runStatusCommand([], c.io, {
        build: async () => {
          const pool = getOpsPool(`postgres://u:p@127.0.0.1:${port}/db`, STATUS_POOL_OPTIONS);
          return {
            database: createPoolDatabase(pool),
            monitorHmac: null,
            monitorOrigin: 'http://127.0.0.1:3101',
            close: () => pool.end()
          };
        },
        deadlineMs: 300,
        closeTimeoutMs: 300
      });
      expect(code).toBe(2);
      expect(c.text()).toContain('deadline_exceeded');
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 8_000);

  it('bounds every pool wait for the status runtime', () => {
    expect(STATUS_POOL_OPTIONS).toMatchObject({
      max: 2,
      connectionTimeoutMillis: 3_000,
      query_timeout: 4_000,
      statement_timeout: 4_000
    });
  });

  it('prints help without environment values and rejects unknown arguments', async () => {
    process.env.OPS_FIXTURE_SECRET = SECRET;
    try {
      const help = io();
      const build = vi.fn();
      expect(await runStatusCommand(['--help'], help.io, { build, deadlineMs: 5_000 })).toBe(0);
      expect(help.text()).toContain('usage: edutrack-ops status');
      expect(help.text()).not.toContain(SECRET);
      expect(build).not.toHaveBeenCalled();
      const bad = io();
      expect(await runStatusCommand(['--nope'], bad.io, { build, deadlineMs: 5_000 })).toBe(2);
      expect(
        await runStatusCommand(['--protocol', 'x'], bad.io, { build, deadlineMs: 5_000 })
      ).toBe(2);
      expect(build).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPS_FIXTURE_SECRET;
    }
  });

  describe('--protocol', () => {
    const rows = [
      { day: '2026-11-19', route: '/internal/v1/monitoring/overview', version: 1, count: 3 },
      { day: '2026-11-19', route: '/internal/v1/monitoring/overview', version: 2, count: 40 },
      { day: '2026-11-20', route: '/internal/v1/monitoring/zalo/link', version: 2, count: 5 }
    ];

    it('calls only the internal v2 protocol-stats route and prints the per day/route/version aggregate', async () => {
      const c = io();
      const database = fakeDatabase([]);
      const fetchImpl = fakeFetch(() => json({ rows }));
      expect(await runStatusCommand(['--protocol'], c.io, deps({ database, fetchImpl }).deps)).toBe(
        0
      );
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(String(fetchImpl.mock.calls[0]![0])).toBe(
        'http://127.0.0.1:3101/internal/v1/monitoring/protocol-stats'
      );
      expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get('x-ops-principal')).toBe(
        'ops_user:edutrack-ops-cli'
      );
      expect(database.query).not.toHaveBeenCalled();
      expect(c.text()).toContain('2026-11-19 /internal/v1/monitoring/overview v1 3');
      expect(c.text()).toContain('2026-11-19 /internal/v1/monitoring/overview v2 40');
      expect(c.text()).toContain('2026-11-20 /internal/v1/monitoring/zalo/link v2 5');
    });

    it.each([
      [
        'unreachable',
        () => {
          throw new Error('ECONNREFUSED');
        }
      ],
      ['http error', () => json({ code: 'X' }, 503)],
      ['no rows (never a zero table)', () => json({ rows: [] })],
      ['missing rows', () => json({})],
      ['malformed row', () => json({ rows: [{ day: 'x', route: '/a', version: 3, count: -1 }] })]
    ])('exits 2 with degraded when the numbers cannot be read: %s', async (_label, handler) => {
      const c = io();
      const code = await runStatusCommand(
        ['--protocol'],
        c.io,
        deps({ fetchImpl: fakeFetch(handler) }).deps
      );
      expect(code).toBe(2);
      expect(c.text()).toMatch(/degraded: protocol_stats_(unavailable|empty|malformed)/u);
      expect(c.text()).not.toMatch(/\bv[12] 0\b/u);
    });

    it('needs the monitor credential', async () => {
      const c = io();
      expect(await runStatusCommand(['--protocol'], c.io, deps({ hmac: null }).deps)).toBe(2);
      expect(c.text()).toContain('protocol_stats_unavailable');
    });
  });
});

describe('dispatcher registration', () => {
  it('registers status on the OM-19b dispatcher without opening anything for --help', async () => {
    const register = vi.fn();
    registerDefaultStatusCommand(register);
    expect(register).toHaveBeenCalledWith('status', expect.any(Function));
    const c = io();
    expect(await runOpsCli(['status', '--help'], c.io)).toBe(0);
    expect(c.text()).toContain('usage: edutrack-ops status');
  });
});
