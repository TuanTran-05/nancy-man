import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProducerTrafficReport,
  evaluateCronWindow,
  runProducerTrafficReportCli,
} from './producer-traffic-report.mjs';

const temporaryDirectories: string[] = [];

function tempDir(prefix = 'om53-report-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const baseInventory = [
  {
    producer: 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api',
    cohort: 'cohort-1',
    period: 'continuous' as const,
  },
  {
    producer: 'browser:edutrack-platform-browser|https://vps.thienuy.edu.vn/edutrack-web',
    cohort: 'cohort-3',
    period: 'continuous' as const,
  },
  {
    producer: 'release:edutrack-web',
    cohort: 'cohort-2',
    period: 'release' as const,
  },
  {
    producer: 'cron:daily-maintenance',
    cohort: 'cohort-1',
    period: 'cron:0 1 * * *' as const,
  },
];

function opsSafeRow(input: {
  at: string;
  host: string;
  route_template: string;
  status: number;
  upstream_status?: string;
  method?: string;
}) {
  return {
    at: input.at,
    host: input.host,
    route_template: input.route_template,
    method: input.method ?? 'POST',
    status: input.status,
    upstream_status: input.upstream_status ?? String(input.status),
    upstream_time: input.upstream_status === '' ? '' : '0.010',
    request_id: 'REQ_test123',
    bytes: 128,
  };
}

describe('OM-53 producer-traffic-report (Step 1)', () => {
  it('counts 2 ingress x 4 producers accurately and separates duplicate from accepted', () => {
    const outDir = tempDir();
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: baseInventory,
      outDir,
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'man',
          producer: 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api',
          outcome: 'accepted',
          count: '3',
        },
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api',
          outcome: 'duplicate',
          count: '2',
        },
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api',
          outcome: 'accepted',
          count: '5',
        },
        {
          bucket: '2026-12-02T01:01:00.000Z',
          route: 'ingest_browser',
          ingress: 'vps',
          producer: 'browser:edutrack-platform-browser|https://vps.thienuy.edu.vn/edutrack-web',
          outcome: 'accepted',
          count: 4,
        },
        {
          bucket: '2026-12-02T01:02:00.000Z',
          route: 'releases',
          ingress: 'vps',
          producer: 'release:edutrack-web',
          outcome: 'accepted',
          count: 1,
        },
        {
          bucket: '2026-12-02T01:05:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: 'cron:daily-maintenance',
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'man', http_status_class: '2xx', count: 3 },
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 7 },
        { bucket: '2026-12-02T01:01:00.000Z', route: 'ingest_browser', ingress: 'vps', http_status_class: '2xx', count: 4 },
        { bucket: '2026-12-02T01:02:00.000Z', route: 'releases', ingress: 'vps', http_status_class: '2xx', count: 1 },
        { bucket: '2026-12-02T01:05:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        ...Array.from({ length: 3 }, () =>
          opsSafeRow({ at: '2026-12-02T01:00:10.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })
        ),
        ...Array.from({ length: 7 }, () =>
          opsSafeRow({ at: '2026-12-02T01:00:20.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })
        ),
        ...Array.from({ length: 4 }, () =>
          opsSafeRow({ at: '2026-12-02T01:01:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/browser', status: 202 })
        ),
        opsSafeRow({ at: '2026-12-02T01:02:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/releases', status: 201 }),
        opsSafeRow({ at: '2026-12-02T01:05:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
      ],
    });

    const apiEntry = report.producers.find(
      (p) => p.producer === 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api'
    )!;
    expect(apiEntry.counts.man.accepted).toBe(3);
    expect(apiEntry.counts.vps.accepted).toBe(5);
    expect(apiEntry.counts.vps.duplicate).toBe(2);
    expect(report.flags).not.toContain('UNCLASSIFIED');
    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.signOff.eligible).toBe(false);
    expect(apiEntry.signOff.eligible).toBe(false);
    expect(report.producers.find((p) => p.producer === 'release:edutrack-web')!.signOff.eligible).toBe(true);
  });

  it('flags UNCLASSIFIED for unlisted producers and blocks sign-off on unknown ingress', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: baseInventory,
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: 'client:rogue-id/unknown-worker',
          outcome: 'accepted',
          count: 1,
        },
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'unknown',
          producer: 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api',
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [],
      opsSafeRows: [],
    });

    expect(report.flags).toContain('UNCLASSIFIED');
    expect(report.unclassifiedProducers).toContain('client:rogue-id/unknown-worker');
    expect(report.signOff.eligible).toBe(false);
    expect(report.signOff.blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('UNCLASSIFIED'),
        expect.stringContaining('UNKNOWN_INGRESS'),
      ])
    );
  });

  it('flags NOT_OBSERVED when cron window is shorter than 1 full cycle', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-02T00:50:00.000Z',
      until: '2026-12-02T01:50:00.000Z',
      inventory: [
        {
          producer: 'cron:daily-maintenance',
          cohort: 'cohort-1',
          period: 'cron:0 1 * * *',
        },
      ],
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: 'cron:daily-maintenance',
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
      ],
    });

    const cronEntry = report.producers[0]!;
    expect(cronEntry.flags).toContain('NOT_OBSERVED');
    expect(report.flags).toContain('NOT_OBSERVED');
    expect(report.signOff.eligible).toBe(false);
  });

  it('flags COVERAGE_GAP for one lost request in the same minute as a multi-item batch (compares by request, not item)', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-02T01:00:00.000Z',
      until: '2026-12-02T02:00:00.000Z',
      inventory: baseInventory.slice(0, 1),
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server_batch',
          ingress: 'vps',
          producer: 'client:0d2db1fb-b97f-4b9b-bf2d-7b79a18238f0/edutrack-api',
          outcome: 'accepted',
          count: 10,
        },
      ],
      // Only 1 request recorded in app ingest_request_minute, while nginx saw 2 requests in that minute.
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server_batch', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server/batch', status: 202 }),
        opsSafeRow({ at: '2026-12-02T01:00:40.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server/batch', status: 202 }),
      ],
    });

    expect(report.flags).toContain('COVERAGE_GAP');
    expect(report.coverageGaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          minute: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server_batch',
          ingress: 'vps',
          statusClass: '2xx',
          nginxCount: 2,
          appCount: 1,
        }),
      ])
    );
    expect(report.signOff.eligible).toBe(false);
  });

  it('flags COVERAGE_GAP when app count is above nginx count (lost nginx log)', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-02T01:00:00.000Z',
      until: '2026-12-02T02:00:00.000Z',
      inventory: baseInventory.slice(0, 1),
      provenanceRows: [],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 2 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
      ],
    });

    expect(report.flags).toContain('COVERAGE_GAP');
    expect(report.coverageGaps[0]).toMatchObject({ nginxCount: 1, appCount: 2 });
  });

  it('classifies edge_only rows separately without comparing against app and blocks sign-off if on man', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [baseInventory[0]!],
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: baseInventory[0]!.producer,
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
        opsSafeRow({ at: '2026-12-02T01:00:15.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 429, upstream_status: '' }),
      ],
    });

    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.edgeOnly.man.ingest_server).toBe(1);
    expect(report.signOff.eligible).toBe(false);
    expect(report.signOff.blockers).toEqual(expect.arrayContaining([expect.stringContaining('MAN_EDGE_ONLY')]));
  });

  it('matches mixed batch with rejected items under HTTP 2xx as 1 request without COVERAGE_GAP', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [baseInventory[0]!],
      provenanceRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server_batch', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 3 },
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server_batch', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'duplicate', count: 1 },
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server_batch', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'rejected_4xx', count: 2 },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server_batch', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server/batch', status: 207 }),
      ],
    });

    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.signOff.eligible).toBe(true);
  });

  it('flags COVERAGE_GAP when INGEST_PROVENANCE_WRITE_FAILED log is present', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [baseInventory[0]!],
      provenanceRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 1 },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
      ],
      provenanceWriteFailureRows: [
        { occurred_at: '2026-12-02T01:04:12.000Z', message: 'INGEST_PROVENANCE_WRITE_FAILED' },
      ],
    });

    expect(report.flags).toContain('COVERAGE_GAP');
    expect(report.signOff.eligible).toBe(false);
  });

  it('blocks sign-off and sets UNCLASSIFIED on man 5xx or unauthenticated', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [baseInventory[0]!],
      provenanceRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 1 },
        { bucket: '2026-12-02T01:01:00.000Z', route: 'ingest_server', ingress: 'man', producer: 'unauthenticated', outcome: 'failed_5xx', count: 1 },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
        { bucket: '2026-12-02T01:01:00.000Z', route: 'ingest_server', ingress: 'man', http_status_class: '5xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
        opsSafeRow({ at: '2026-12-02T01:01:05.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 503 }),
      ],
    });

    expect(report.flags).toContain('UNCLASSIFIED');
    expect(report.signOff.eligible).toBe(false);
  });

  it('writes daily summary files and re-reads archived days across a 40-day window', () => {
    const outDir = tempDir();
    // Day 1 (40 days before end) has a man event recorded when it was inside the 30-day DB window.
    buildProducerTrafficReport({
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-11-02T00:00:00.000Z',
      inventory: [baseInventory[0]!],
      outDir,
      provenanceRows: [
        { bucket: '2026-11-01T10:00:00.000Z', route: 'ingest_server', ingress: 'man', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 2 },
      ],
      requestRows: [
        { bucket: '2026-11-01T10:00:00.000Z', route: 'ingest_server', ingress: 'man', http_status_class: '2xx', count: 2 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-11-01T10:00:01.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
        opsSafeRow({ at: '2026-11-01T10:00:02.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
      ],
    });
    expect(existsSync(join(outDir, '2026-11-01.json'))).toBe(true);

    // 40 days later, live DB only returns recent days (2026-12-05), while 2026-11-01 was purged from DB.
    const fortyDayReport = buildProducerTrafficReport({
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-12-11T00:00:00.000Z',
      inventory: [baseInventory[0]!],
      outDir,
      provenanceRows: [
        { bucket: '2026-12-05T10:00:00.000Z', route: 'ingest_server', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 4 },
      ],
      requestRows: [
        { bucket: '2026-12-05T10:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 4 },
      ],
      opsSafeRows: Array.from({ length: 4 }, (_, index) =>
        opsSafeRow({ at: `2026-12-05T10:00:0${index + 1}.000Z`, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })
      ),
    });

    expect(existsSync(join(outDir, '2026-12-05.json'))).toBe(true);
    const archivedDay = JSON.parse(readFileSync(join(outDir, '2026-11-01.json'), 'utf8'));
    expect(archivedDay.producers[baseInventory[0]!.producer].man.accepted).toBe(2);

    const entry = fortyDayReport.producers[0]!;
    expect(entry.counts.man.accepted).toBe(2);
    expect(entry.counts.vps.accepted).toBe(4);
    expect(fortyDayReport.signOff.eligible).toBe(false);
  });

  it('treats retired browser:lookup as exempt from vps accepted>0 and residual man cache traffic', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [
        baseInventory[0]!,
        {
          producer: 'browser:edutrack-platform-browser|https://tracuu.thienuy.edu.vn/edutrack-lookup',
          cohort: 'cohort-3',
          period: 'continuous',
          retired: true,
          retiredAt: '2026-12-14T11:37:42+07:00',
        },
      ],
      provenanceRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 2 },
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_browser', ingress: 'man', producer: 'browser:edutrack-platform-browser|https://tracuu.thienuy.edu.vn/edutrack-lookup', outcome: 'accepted', count: 1 },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 2 },
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_browser', ingress: 'man', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:01.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
        opsSafeRow({ at: '2026-12-02T01:00:02.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
        opsSafeRow({ at: '2026-12-02T01:00:03.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/browser', status: 202 }),
      ],
    });

    const lookup = report.producers.find(
      (p) => p.producer === 'browser:edutrack-platform-browser|https://tracuu.thienuy.edu.vn/edutrack-lookup'
    )!;
    expect(lookup.retired).toBe(true);
    expect(lookup.flags).not.toContain('NOT_OBSERVED');
    expect(lookup.flags).not.toContain('UNCLASSIFIED');
    expect(lookup.signOff.eligible).toBe(true);
    expect(report.signOff.eligible).toBe(true);
  });

  it('tracks Zalo bot webhook separately via ops_safe without requiring ingest_request_minute', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [
        {
          producer: 'webhook:zalo-bot',
          cohort: 'cohort-4',
          period: 'continuous',
        },
      ],
      provenanceRows: [],
      requestRows: [],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:00.000Z', host: 'vps.thienuy.edu.vn', route_template: '/ops-hooks/zalo-bot', status: 200 }),
      ],
    });

    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.webhook.vps['2xx']).toBe(1);
    expect(report.webhook.man['2xx']).toBe(0);
    expect(report.signOff.eligible).toBe(true);
  });

  it('runs via CLI helper with inventory JSON and output directory', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const result = await runProducerTrafficReportCli(
      ['--since', '2026-12-01T00:00:00.000Z', '--until', '2026-12-09T00:00:00.000Z', '--inventory', inventoryFile, '--out', outDir],
      {
        loadData: async () => ({
          provenanceRows: [
            { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 1 },
          ],
          requestRows: [
            { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
          ],
          opsSafeRows: [
            opsSafeRow({ at: '2026-12-02T01:00:01.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(result.signOff.eligible).toBe(true);
    expect(existsSync(join(outDir, '2026-12-02.json'))).toBe(true);
  });
});

describe('OM-53 review r1 regression checks', () => {
  it('blocks sign-off when ops-web (pre-OM-54, requireVpsAccepted: false) still sends man traffic, and passes when man is 0', () => {
    const opsWebEntry = {
      producer: 'browser:ops-web-public-key|https://man.thienuy.edu.vn/edutrack-ops-web-browser',
      cohort: 'cohort-3-browser-legacy-ops',
      period: 'continuous' as const,
      retired: false,
      requireVpsAccepted: false,
    };

    const withManTraffic = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [opsWebEntry],
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_browser',
          ingress: 'man',
          producer: opsWebEntry.producer,
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_browser', ingress: 'man', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/browser', status: 202 }),
      ],
    });
    expect(withManTraffic.producers[0]?.signOff.eligible).toBe(false);
    expect(withManTraffic.producers[0]?.signOff.blockers).toContain('MAN_TRAFFIC_NONZERO');
    expect(withManTraffic.signOff.eligible).toBe(false);

    const withZeroMan = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [opsWebEntry],
      provenanceRows: [],
      requestRows: [],
      opsSafeRows: [],
    });
    expect(withZeroMan.producers[0]?.signOff.eligible).toBe(true);
    expect(withZeroMan.signOff.eligible).toBe(true);
  });

  it('never exempts retired entries that lack a retiredAt timestamp from man=0 sign-off', () => {
    const report = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory: [
        {
          producer: 'browser:ops-web-public-key|https://man.thienuy.edu.vn/edutrack-ops-web-browser',
          cohort: 'cohort-3-browser-legacy-ops',
          period: 'continuous',
          retired: true,
        },
      ],
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_browser',
          ingress: 'man',
          producer: 'browser:ops-web-public-key|https://man.thienuy.edu.vn/edutrack-ops-web-browser',
          outcome: 'rejected_4xx',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_browser', ingress: 'man', http_status_class: '4xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/browser', status: 403 }),
      ],
    });
    expect(report.producers[0]?.signOff.eligible).toBe(false);
    expect(report.signOff.eligible).toBe(false);
  });

  it('computes true calendar intervals for leap-day, leap-year, and sparse monthly crons', () => {
    // 0 0 29 2 *: 2024-02-29 -> 2025-02-28 (365d) must NOT be sufficient; next fire is 2028-02-29 (1461d).
    const leapTooShort = evaluateCronWindow(
      '0 0 29 2 *',
      Date.parse('2024-02-29T00:00:00+07:00'),
      Date.parse('2025-02-28T00:00:00+07:00'),
      'Asia/Ho_Chi_Minh'
    );
    expect(leapTooShort.scheduledCount).toBe(1);
    expect(leapTooShort.sufficientCycle).toBe(false);
    expect(leapTooShort.cycleMs).toBeGreaterThanOrEqual(1461 * 24 * 60 * 60 * 1_000);

    const leapFullCycle = evaluateCronWindow(
      '0 0 29 2 *',
      Date.parse('2024-02-29T00:00:00+07:00'),
      Date.parse('2028-02-29T01:00:00+07:00'),
      'Asia/Ho_Chi_Minh'
    );
    expect(leapFullCycle.sufficientCycle).toBe(true);

    // 0 0 31 * *: 31-day window starting Jan 31 skips Feb -> next fire Mar 31 (59d, max gap 61d).
    const monthly31Short = evaluateCronWindow(
      '0 0 31 * *',
      Date.parse('2026-01-31T00:00:00+07:00'),
      Date.parse('2026-03-03T00:00:00+07:00'),
      'Asia/Ho_Chi_Minh'
    );
    expect(monthly31Short.scheduledCount).toBe(1);
    expect(monthly31Short.sufficientCycle).toBe(false);
    expect(monthly31Short.cycleMs).toBeGreaterThanOrEqual(59 * 24 * 60 * 60 * 1_000);

    // 0 0 1 1 * in leap year 2024 requires 366 days, not 365.
    const leapAnnualShort = evaluateCronWindow(
      '0 0 1 1 *',
      Date.parse('2024-01-01T00:00:00+07:00'),
      Date.parse('2024-12-31T00:00:00+07:00'),
      'Asia/Ho_Chi_Minh'
    );
    expect(leapAnnualShort.scheduledCount).toBe(1);
    expect(leapAnnualShort.sufficientCycle).toBe(false);

    // Report integration with 0 0 29 2 * must block sign-off with NOT_OBSERVED on 365-day window.
    const report = buildProducerTrafficReport({
      since: '2024-02-28T17:00:00.000Z',
      until: '2025-02-27T17:00:00.000Z',
      inventory: [{ producer: 'cron:leap-day', cohort: 'cohort-1', period: 'cron:0 0 29 2 *' }],
      provenanceRows: [
        { bucket: '2024-02-28T17:00:00.000Z', route: 'ingest_server', ingress: 'vps', producer: 'cron:leap-day', outcome: 'accepted', count: 1 },
      ],
      requestRows: [
        { bucket: '2024-02-28T17:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2024-02-28T17:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
      ],
    });
    expect(report.producers[0]?.flags).toContain('NOT_OBSERVED');
    expect(report.signOff.eligible).toBe(false);
  });

  it('includes edutrack-ops-failsafe and keeps ops-web in the man=0 gate in P5-producer-inventory.json', () => {
    const inventoryPath = '/home/deploy/edutrack-orch-20261107/ops-merge/evidence/P5-producer-inventory.json';
    if (!existsSync(inventoryPath)) return;
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8')) as {
      producers: Array<{ producer: string; retired?: boolean; requireVpsAccepted?: boolean }>;
    };
    const failsafe = inventory.producers.find(
      (entry) => entry.producer === 'client:c54d5952-f5d6-47b2-a2de-959d6012d5ee/edutrack-ops-failsafe'
    );
    expect(failsafe).toBeDefined();

    const opsWeb = inventory.producers.find(
      (entry) => entry.producer === 'browser:ops-web-public-key|https://man.thienuy.edu.vn/edutrack-ops-web-browser'
    );
    expect(opsWeb).toBeDefined();
    expect(opsWeb?.retired).not.toBe(true);

    const reportWithFailsafeAndOpsWebMan = buildProducerTrafficReport({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-09T00:00:00.000Z',
      inventory,
      provenanceRows: [
        {
          bucket: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: 'client:c54d5952-f5d6-47b2-a2de-959d6012d5ee/edutrack-ops-failsafe',
          outcome: 'accepted',
          count: 1,
        },
        {
          bucket: '2026-12-02T01:01:00.000Z',
          route: 'ingest_browser',
          ingress: 'man',
          producer: 'browser:ops-web-public-key|https://man.thienuy.edu.vn/edutrack-ops-web-browser',
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T01:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
        { bucket: '2026-12-02T01:01:00.000Z', route: 'ingest_browser', ingress: 'man', http_status_class: '2xx', count: 1 },
      ],
      opsSafeRows: [
        opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
        opsSafeRow({ at: '2026-12-02T01:01:05.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/browser', status: 202 }),
      ],
    });
    expect(reportWithFailsafeAndOpsWebMan.unclassifiedProducers).not.toContain(
      'client:c54d5952-f5d6-47b2-a2de-959d6012d5ee/edutrack-ops-failsafe'
    );
    expect(
      reportWithFailsafeAndOpsWebMan.producers.find(
        (entry) => entry.producer === 'browser:ops-web-public-key|https://man.thienuy.edu.vn/edutrack-ops-web-browser'
      )?.signOff.eligible
    ).toBe(false);
    expect(reportWithFailsafeAndOpsWebMan.signOff.eligible).toBe(false);
  });
});
