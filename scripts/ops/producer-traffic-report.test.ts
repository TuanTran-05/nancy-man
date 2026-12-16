import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProducerTrafficReport,
  evaluateCronWindow,
  parseProducerTrafficReportArgs,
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

describe('OPS-REPORT-SAFE-LOG-FILE --ops-safe-log streaming', () => {
  it('parses repeatable --ops-safe-log arguments and includes it in usage', () => {
    const parsed = parseProducerTrafficReportArgs([
      '--since',
      '2026-12-01T00:00:00.000Z',
      '--until',
      '2026-12-09T00:00:00.000Z',
      '--inventory',
      '/tmp/inv.json',
      '--out',
      '/tmp/out',
      '--ops-safe-log',
      '/var/log/nginx/edutrack-ops-safe.log',
      '--ops-safe-log',
      '/var/log/nginx/edutrack-ops-safe.log.1',
      '--ops-safe-log',
      '/var/log/nginx/edutrack-ops-safe.log.2.gz',
    ]);
    expect(parsed.opsSafeLogs).toEqual([
      '/var/log/nginx/edutrack-ops-safe.log',
      '/var/log/nginx/edutrack-ops-safe.log.1',
      '/var/log/nginx/edutrack-ops-safe.log.2.gz',
    ]);

    expect(() => parseProducerTrafficReportArgs(['--since', '2026-12-01T00:00:00Z'])).toThrow(
      /--ops-safe-log/
    );
    expect(() =>
      parseProducerTrafficReportArgs([
        '--since',
        '2026-12-01T00:00:00Z',
        '--until',
        '2026-12-02T00:00:00Z',
        '--inventory',
        '/tmp/inv.json',
        '--out',
        '/tmp/out',
        '--ops-safe-log',
      ])
    ).toThrow(/--ops-safe-log requires a value/);
  });

  it('streams plain and .gz ops_safe logs, skips malformed lines with opsSafeParseErrors, and filters [since, until)', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const plainLog = join(dir, 'edutrack-ops-safe.log');
    const gzLog = join(dir, 'edutrack-ops-safe.log.2.gz');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      inventoryFile,
      JSON.stringify({
        schemaVersion: 1,
        producers: [
          baseInventory[0]!,
          { producer: 'webhook:zalo-bot', cohort: 'cohort-4', period: 'continuous' },
        ],
      })
    );

    const secretMarker = 'SHOULD_NOT_APPEAR_IN_REPORT_OUTPUT';
    writeFileSync(
      plainLog,
      [
        // Exact at since boundary (included)
        JSON.stringify(opsSafeRow({ at: '2026-12-01T00:00:00.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
        // Non-ingest route (ignored, not a parse error)
        JSON.stringify(opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/assets/:file', status: 200 })),
        // Broken lines
        `not-json-${secretMarker}`,
        '{"at":"2026-12-02T01:00:00Z","host":',
        '{"host":"vps.thienuy.edu.vn","route_template":"/api/v1/ingest/server"}', // missing at
        // Exact at until boundary (excluded)
        JSON.stringify(opsSafeRow({ at: '2026-12-09T00:00:00.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
      ].join('\n') + '\n'
    );

    writeFileSync(
      gzLog,
      gzipSync(
        [
          // Before since (excluded)
          JSON.stringify(opsSafeRow({ at: '2026-11-30T23:59:59.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
          // Inside window in .gz
          JSON.stringify(opsSafeRow({ at: '2026-12-03T02:00:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/ops-hooks/zalo-bot', status: 200 })),
          '[]', // non-object JSON -> parse error
        ].join('\n') + '\n'
      )
    );

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        '2026-12-01T00:00:00.000Z',
        '--until',
        '2026-12-09T00:00:00.000Z',
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        plainLog,
        '--ops-safe-log',
        gzLog,
      ],
      {
        loadData: async () => ({
          provenanceRows: [
            {
              bucket: '2026-12-01T00:00:00.000Z',
              route: 'ingest_server',
              ingress: 'vps',
              producer: baseInventory[0]!.producer,
              outcome: 'accepted',
              count: 1,
            },
          ],
          requestRows: [
            { bucket: '2026-12-01T00:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
          ],
          // Must be ignored when --ops-safe-log is provided
          opsSafeRows: [
            opsSafeRow({ at: '2026-12-02T05:00:00.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 500 }),
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.edgeSource).toBe('file');
    expect(report.opsSafeParseErrors).toBe(4);
    expect(report.maxOpsSafeParseErrors).toBe(0);
    expect(report.opsSafeFiles).toEqual([
      {
        path: plainLog,
        lines: 6,
        inWindowRows: 2,
        parseErrors: 3,
        blankLines: 0,
        firstAt: '2026-12-01T00:00:00.000Z',
        lastAt: '2026-12-02T01:00:05.000Z',
      },
      {
        path: gzLog,
        lines: 3,
        inWindowRows: 1,
        parseErrors: 1,
        blankLines: 0,
        firstAt: '2026-12-03T02:00:10.000Z',
        lastAt: '2026-12-03T02:00:10.000Z',
      },
    ]);
    expect(JSON.stringify(report)).not.toContain(secretMarker);
    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.webhook.vps['2xx']).toBe(1);
    expect(report.webhook.man['2xx']).toBe(0);
    expect(report.signOff.blockers).toEqual(
      expect.arrayContaining(['OPS_SAFE_PARSE_ERRORS', 'OPS_SAFE_COVERAGE_GAP'])
    );
    expect(report.signOff.eligible).toBe(false);
  });

  it('routes /ops-hooks/zalo-bot to webhook.vps and /api/zalo-bot/webhook to webhook.man from files', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'ops-safe.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      inventoryFile,
      JSON.stringify({
        schemaVersion: 1,
        producers: [{ producer: 'webhook:zalo-bot', cohort: 'cohort-4', period: 'continuous' }],
      })
    );

    writeFileSync(
      logFile,
      [
        JSON.stringify(opsSafeRow({ at: '2026-12-02T01:00:00.000Z', host: 'vps.thienuy.edu.vn', route_template: '/ops-hooks/zalo-bot', status: 200 })),
        JSON.stringify(opsSafeRow({ at: '2026-12-02T01:01:00.000Z', host: 'vps.thienuy.edu.vn', route_template: '/ops-hooks/zalo-bot', status: 403 })),
        JSON.stringify(opsSafeRow({ at: '2026-12-02T01:02:00.000Z', host: 'man.thienuy.edu.vn', route_template: '/api/zalo-bot/webhook', status: 200 })),
      ].join('\n') + '\n'
    );

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        '2026-12-01T00:00:00.000Z',
        '--until',
        '2026-12-09T00:00:00.000Z',
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        logFile,
      ],
      {
        loadData: async () => ({
          provenanceRows: [],
          requestRows: [],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.webhook.vps['2xx']).toBe(1);
    expect(report.webhook.vps['4xx']).toBe(1);
    expect(report.webhook.man['2xx']).toBe(1);
    const webhookProducer = report.producers.find((p) => p.producer === 'webhook:zalo-bot')!;
    expect(webhookProducer.counts.vps.accepted).toBe(1);
    expect(webhookProducer.counts.vps.rejected_4xx).toBe(1);
    expect(webhookProducer.counts.man.accepted).toBe(1);
    expect(report.signOff.blockers).toContain('MAN_WEBHOOK_TRAFFIC');
    expect(report.signOff.eligible).toBe(false);
  });

  it('reconciles minute counts against ingest_request_minute using file rows and still reads provenanceWriteFailureRows from DB', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'ops-safe.log.1');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    // 2 nginx requests at 01:00Z, but app ingest_request_minute only saw 1 -> COVERAGE_GAP
    writeFileSync(
      logFile,
      [
        JSON.stringify(opsSafeRow({ at: '2026-12-02T01:00:05.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
        JSON.stringify(opsSafeRow({ at: '2026-12-02T01:00:40.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
      ].join('\n') + '\n'
    );

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        '2026-12-01T00:00:00.000Z',
        '--until',
        '2026-12-09T00:00:00.000Z',
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        logFile,
      ],
      {
        loadData: async () => ({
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
          provenanceWriteFailureRows: [
            { occurred_at: '2026-12-02T01:05:00.000Z', message: 'INGEST_PROVENANCE_WRITE_FAILED' },
          ],
        }),
      }
    );

    expect(report.edgeSource).toBe('file');
    expect(report.flags).toContain('COVERAGE_GAP');
    expect(report.coverageGaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          minute: '2026-12-02T01:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          statusClass: '2xx',
          reason: 'APP_COUNT_BELOW_NGINX',
          nginxCount: 2,
          appCount: 1,
        }),
        expect.objectContaining({
          minute: '2026-12-02T01:05:00.000Z',
          reason: 'INGEST_PROVENANCE_WRITE_FAILED',
        }),
      ])
    );
  });

  it('preserves existing log_events behavior when --ops-safe-log is omitted', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        '2026-12-01T00:00:00.000Z',
        '--until',
        '2026-12-09T00:00:00.000Z',
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
      ],
      {
        loadData: async () => ({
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
            opsSafeRow({ at: '2026-12-02T01:00:01.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 }),
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.edgeSource).toBe('log_events');
    expect(report.opsSafeFiles).toEqual([]);
    expect(report.opsSafeParseErrors).toBe(0);
    expect(report.opsSafeCoverage).toBeNull();
    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.signOff.eligible).toBe(true);
  });

  it('handles empty log/.gz files cleanly (with OPS_SAFE_COVERAGE_GAP) and rejects on missing or corrupt .gz files', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const emptyLog = join(dir, 'empty.log');
    const emptyGz = join(dir, 'empty.log.1.gz');
    const corruptGz = join(dir, 'corrupt.log.2.gz');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));
    writeFileSync(emptyLog, '');
    writeFileSync(emptyGz, gzipSync(''));
    writeFileSync(corruptGz, Buffer.from('not-a-gzip-stream'));

    const emptyReport = await runProducerTrafficReportCli(
      [
        '--since',
        '2026-12-01T00:00:00.000Z',
        '--until',
        '2026-12-09T00:00:00.000Z',
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        emptyLog,
        '--ops-safe-log',
        emptyGz,
      ],
      {
        loadData: async () => ({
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
          requestRows: [],
          provenanceWriteFailureRows: [],
        }),
      }
    );
    expect(emptyReport.edgeSource).toBe('file');
    expect(emptyReport.opsSafeFiles).toEqual([
      {
        path: emptyLog,
        lines: 0,
        inWindowRows: 0,
        parseErrors: 0,
        blankLines: 0,
        firstAt: null,
        lastAt: null,
      },
      {
        path: emptyGz,
        lines: 0,
        inWindowRows: 0,
        parseErrors: 0,
        blankLines: 0,
        firstAt: null,
        lastAt: null,
      },
    ]);
    expect(emptyReport.opsSafeParseErrors).toBe(0);
    expect(emptyReport.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(emptyReport.signOff.eligible).toBe(false);

    await expect(
      runProducerTrafficReportCli(
        [
          '--since',
          '2026-12-01T00:00:00.000Z',
          '--until',
          '2026-12-09T00:00:00.000Z',
          '--inventory',
          inventoryFile,
          '--out',
          outDir,
          '--ops-safe-log',
          join(dir, 'missing.log'),
        ],
        {
          loadData: async () => ({ provenanceRows: [], requestRows: [], provenanceWriteFailureRows: [] }),
        }
      )
    ).rejects.toThrow();

    await expect(
      runProducerTrafficReportCli(
        [
          '--since',
          '2026-12-01T00:00:00.000Z',
          '--until',
          '2026-12-09T00:00:00.000Z',
          '--inventory',
          inventoryFile,
          '--out',
          outDir,
          '--ops-safe-log',
          corruptGz,
        ],
        {
          loadData: async () => ({ provenanceRows: [], requestRows: [], provenanceWriteFailureRows: [] }),
        }
      )
    ).rejects.toThrow();
  });
});

describe('OPS-REPORT-SAFE-LOG-FILE r1 fail-closed sign-off gates', () => {
  function buildContinuousTimestamps(sinceIso: string, untilIso: string, stepHours = 4): string[] {
    const start = Date.parse(sinceIso);
    const end = Date.parse(untilIso);
    const stepMs = stepHours * 60 * 60 * 1_000;
    const result: string[] = [];
    for (let t = start + 15 * 60 * 1_000; t < end; t += stepMs) {
      result.push(new Date(t).toISOString());
    }
    const lastExpected = new Date(end - 15 * 60 * 1_000).toISOString();
    if (result[result.length - 1] !== lastExpected) result.push(lastExpected);
    return result;
  }

  it('passes signOff cleanly when plain + .gz files cover window with 0 parse errors and no overlap', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const gzOlder = join(dir, 'ops-safe.log.2.gz');
    const plainNewer = join(dir, 'ops-safe.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    const timestamps = buildContinuousTimestamps(since, until, 5);
    const splitAt = Math.floor(timestamps.length / 2);

    const makeLine = (at: string, route = '/api/v1/health/:path*') =>
      JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: route, status: 200 }));

    // Put an ingest line at timestamps[1] and touch the 1s rotation boundary cleanly
    const olderLines = timestamps.slice(0, splitAt).map((at, idx) =>
      makeLine(at, idx === 1 ? '/api/v1/ingest/server' : '/api/v1/health/:path*')
    );
    const boundaryAt = timestamps[splitAt]!;
    olderLines.push(makeLine(boundaryAt));
    const newerLines = [makeLine(boundaryAt), ...timestamps.slice(splitAt + 1).map((at) => makeLine(at))];

    writeFileSync(gzOlder, gzipSync(olderLines.join('\n') + '\n'));
    writeFileSync(plainNewer, newerLines.join('\n') + '\n');

    const ingestAt = timestamps[1]!;
    const ingestBucket = new Date(Math.floor(Date.parse(ingestAt) / 60_000) * 60_000).toISOString();

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        plainNewer,
        '--ops-safe-log',
        gzOlder,
      ],
      {
        loadData: async () => ({
          provenanceRows: [
            {
              bucket: ingestBucket,
              route: 'ingest_server',
              ingress: 'vps',
              producer: baseInventory[0]!.producer,
              outcome: 'accepted',
              count: 1,
            },
          ],
          requestRows: [
            { bucket: ingestBucket, route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.edgeSource).toBe('file');
    expect(report.opsSafeParseErrors).toBe(0);
    expect(report.opsSafeCoverage).toMatchObject({
      edgeToleranceMs: 3_600_000,
      maxAllowedGapMs: 21_600_000,
      reasons: [],
    });
    expect(report.flags).toEqual([]);
    expect(report.signOff.blockers).toEqual([]);
    expect(report.signOff.eligible).toBe(true);
  });

  it('blocks signOff on OPS_SAFE_PARSE_ERRORS by default (>0) and respects --max-ops-safe-parse-errors', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'ops-safe.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    const timestamps = buildContinuousTimestamps(since, until, 5);
    const ingestAt = timestamps[0]!;
    const ingestBucket = new Date(Math.floor(Date.parse(ingestAt) / 60_000) * 60_000).toISOString();

    const lines = [
      JSON.stringify(opsSafeRow({ at: ingestAt, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
      ...timestamps.slice(1).map((at) =>
        JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/health/:path*', status: 200 }))
      ),
      'corrupt-line-1',
      'corrupt-line-2',
      '', // blank line must be counted separately and NOT as a parse error
    ];
    writeFileSync(logFile, lines.join('\n') + '\n');

    const loadMock = async () => ({
      provenanceRows: [
        {
          bucket: ingestBucket,
          route: 'ingest_server',
          ingress: 'vps',
          producer: baseInventory[0]!.producer,
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: ingestBucket, route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      provenanceWriteFailureRows: [],
    });

    const blocked = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', logFile],
      { loadData: loadMock }
    );
    expect(blocked.opsSafeParseErrors).toBe(2);
    expect(blocked.opsSafeFiles[0]?.blankLines).toBe(1);
    expect(blocked.signOff.blockers).toContain('OPS_SAFE_PARSE_ERRORS');
    expect(blocked.flags).toContain('OPS_SAFE_PARSE_ERRORS');
    expect(blocked.signOff.eligible).toBe(false);

    const allowed = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        logFile,
        '--max-ops-safe-parse-errors',
        '2',
      ],
      { loadData: loadMock }
    );
    expect(allowed.maxOpsSafeParseErrors).toBe(2);
    expect(allowed.signOff.blockers).not.toContain('OPS_SAFE_PARSE_ERRORS');
    expect(allowed.signOff.eligible).toBe(true);

    expect(() =>
      parseProducerTrafficReportArgs([
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--max-ops-safe-parse-errors',
        '-1',
      ])
    ).toThrow(/non-negative integer/);
  });

  it('dedupes identical files via realpath/inode and flags OPS_SAFE_FILES_OVERLAP for distinct overlapping files', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const log1 = join(dir, 'ops-safe.log.1');
    const symlink1 = join(dir, 'ops-safe-symlink.log');
    const log1GzCopy = join(dir, 'ops-safe.log.1.gz');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    const timestamps = buildContinuousTimestamps(since, until, 5);
    const ingestAt = timestamps[0]!;
    const ingestBucket = new Date(Math.floor(Date.parse(ingestAt) / 60_000) * 60_000).toISOString();
    const content = [
      JSON.stringify(opsSafeRow({ at: ingestAt, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
      ...timestamps.slice(1).map((at) =>
        JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/health/:path*', status: 200 }))
      ),
    ].join('\n') + '\n';

    writeFileSync(log1, content);
    symlinkSync(log1, symlink1);
    writeFileSync(log1GzCopy, gzipSync(content));

    const loadMock = async () => ({
      provenanceRows: [
        {
          bucket: ingestBucket,
          route: 'ingest_server',
          ingress: 'vps',
          producer: baseInventory[0]!.producer,
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: ingestBucket, route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      provenanceWriteFailureRows: [],
    });

    // Same physical file passed via original path + symlink -> deduped, no double count, eligible=true
    const dedupedReport = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        log1,
        '--ops-safe-log',
        symlink1,
      ],
      { loadData: loadMock }
    );
    expect(dedupedReport.opsSafeFiles).toHaveLength(1);
    expect(dedupedReport.signOff.blockers).not.toContain('OPS_SAFE_FILES_OVERLAP');
    expect(dedupedReport.signOff.eligible).toBe(true);

    // Distinct files (.log.1 + .log.1.gz copy) with overlapping timestamps -> OPS_SAFE_FILES_OVERLAP
    const overlapReport = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        log1,
        '--ops-safe-log',
        log1GzCopy,
      ],
      { loadData: loadMock }
    );
    expect(overlapReport.opsSafeFiles).toHaveLength(2);
    expect(overlapReport.signOff.blockers).toContain('OPS_SAFE_FILES_OVERLAP');
    expect(overlapReport.flags).toContain('OPS_SAFE_FILES_OVERLAP');
    expect(overlapReport.signOff.eligible).toBe(false);
  });

  it('flags OPS_SAFE_COVERAGE_GAP for start > since+1h, end < until-1h, or internal gap > 6h', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    const makeHealth = (at: string) =>
      JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/health/:path*', status: 200 }));

    const loadMock = async () => ({
      provenanceRows: [
        {
          bucket: '2026-12-02T00:00:00.000Z',
          route: 'ingest_server',
          ingress: 'vps',
          producer: baseInventory[0]!.producer,
          outcome: 'accepted',
          count: 1,
        },
      ],
      requestRows: [
        { bucket: '2026-12-02T00:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
      ],
      provenanceWriteFailureRows: [],
    });

    // 1) Start > since + 1h (first row at 01:05Z)
    const lateStartLog = join(dir, 'late-start.log');
    const lateTimestamps = buildContinuousTimestamps('2026-12-01T01:05:00.000Z', until, 5);
    writeFileSync(
      lateStartLog,
      [
        makeHealth('2026-12-01T01:05:00.000Z'),
        JSON.stringify(opsSafeRow({ at: '2026-12-02T00:00:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
        ...lateTimestamps.map(makeHealth),
      ].join('\n') + '\n'
    );
    const lateReport = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', lateStartLog],
      { loadData: loadMock }
    );
    expect(lateReport.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(lateReport.opsSafeCoverage?.reasons).toContain('START_GAP_EXCEEDS_TOLERANCE');
    expect(lateReport.signOff.eligible).toBe(false);

    // 2) End < until - 1h (last row at 2026-12-08T22:50:00Z)
    const earlyEndLog = join(dir, 'early-end.log');
    const earlyTimestamps = buildContinuousTimestamps(since, '2026-12-08T22:50:00.000Z', 5);
    writeFileSync(
      earlyEndLog,
      [
        JSON.stringify(opsSafeRow({ at: '2026-12-02T00:00:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
        ...earlyTimestamps.map(makeHealth),
      ].join('\n') + '\n'
    );
    const earlyReport = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', earlyEndLog],
      { loadData: loadMock }
    );
    expect(earlyReport.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(earlyReport.opsSafeCoverage?.reasons).toContain('END_GAP_EXCEEDS_TOLERANCE');
    expect(earlyReport.signOff.eligible).toBe(false);

    // 3) Internal consecutive gap > 6h (6h 01m gap between 02:00 and 08:01 on 2026-12-03)
    const internalGapLog = join(dir, 'internal-gap.log');
    const partA = buildContinuousTimestamps(since, '2026-12-03T02:15:00.000Z', 5);
    const partB = buildContinuousTimestamps('2026-12-03T08:00:00.000Z', until, 5);
    writeFileSync(
      internalGapLog,
      [
        JSON.stringify(opsSafeRow({ at: '2026-12-02T00:00:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })),
        ...partA.slice(0, -1).map(makeHealth),
        makeHealth('2026-12-03T02:00:00.000Z'),
        makeHealth('2026-12-03T08:01:00.000Z'),
        ...partB.slice(1).map(makeHealth),
      ].join('\n') + '\n'
    );
    const gapReport = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', internalGapLog],
      { loadData: loadMock }
    );
    expect(gapReport.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(gapReport.opsSafeCoverage?.reasons).toContain('INTERNAL_GAP_EXCEEDS_MAX');
    expect(gapReport.opsSafeCoverage?.maxObservedGapMs).toBeGreaterThan(6 * 60 * 60 * 1_000);
    expect(gapReport.signOff.eligible).toBe(false);
  });
});

describe('OPS-REPORT-SAFE-LOG-FILE r2 HTTP method filtering & edgeNonPost', () => {
  function buildContinuousTimestamps(sinceIso: string, untilIso: string, stepHours = 4): string[] {
    const start = Date.parse(sinceIso);
    const end = Date.parse(untilIso);
    const stepMs = stepHours * 60 * 60 * 1_000;
    const result: string[] = [];
    for (let t = start + 15 * 60 * 1_000; t < end; t += stepMs) {
      result.push(new Date(t).toISOString());
    }
    const lastExpected = new Date(end - 15 * 60 * 1_000).toISOString();
    if (result[result.length - 1] !== lastExpected) result.push(lastExpected);
    return result;
  }

  it('excludes vps OPTIONS 204 preflight from minute reconciliation (no APP_COUNT_BELOW_NGINX) and tracks edgeNonPost', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'ops-safe.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      inventoryFile,
      JSON.stringify({
        schemaVersion: 1,
        producers: [baseInventory[1]!, baseInventory[2]!],
      })
    );

    const since = '2026-12-15T14:24:00.000Z';
    const until = '2026-12-15T15:06:28.000Z';
    const minute = '2026-12-15T14:45:00.000Z';
    const browserPosts = Array.from({ length: 19 }, (_, idx) =>
      JSON.stringify(
        opsSafeRow({
          at: `2026-12-15T14:45:${String(idx + 1).padStart(2, '0')}.000Z`,
          host: 'vps.thienuy.edu.vn',
          route_template: '/api/v1/ingest/browser',
          method: 'POST',
          status: 202,
        })
      )
    );
    const preflightOptions = JSON.stringify(
      opsSafeRow({
        at: '2026-12-15T14:45:25.000Z',
        host: 'vps.thienuy.edu.vn',
        route_template: '/api/v1/ingest/browser',
        method: 'OPTIONS',
        status: 204,
      })
    );
    const releasePost = JSON.stringify(
      opsSafeRow({
        at: '2026-12-15T14:50:10.000Z',
        host: 'vps.thienuy.edu.vn',
        route_template: '/api/v1/releases',
        method: 'POST',
        status: 201,
      })
    );
    const releaseGet = JSON.stringify(
      opsSafeRow({
        at: '2026-12-15T14:50:12.000Z',
        host: 'vps.thienuy.edu.vn',
        route_template: '/api/v1/releases',
        method: 'GET',
        status: 405,
      })
    );

    writeFileSync(
      logFile,
      [...browserPosts, preflightOptions, releasePost, releaseGet].join('\n') + '\n'
    );

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--min-days',
        '0.01',
        '--ops-safe-log',
        logFile,
      ],
      {
        loadData: async () => ({
          provenanceRows: [
            {
              bucket: minute,
              route: 'ingest_browser',
              ingress: 'vps',
              producer: baseInventory[1]!.producer,
              outcome: 'accepted',
              count: 19,
            },
            {
              bucket: '2026-12-15T14:50:00.000Z',
              route: 'releases',
              ingress: 'vps',
              producer: baseInventory[2]!.producer,
              outcome: 'accepted',
              count: 1,
            },
          ],
          requestRows: [
            { bucket: minute, route: 'ingest_browser', ingress: 'vps', http_status_class: '2xx', count: 19 },
            { bucket: '2026-12-15T14:50:00.000Z', route: 'releases', ingress: 'vps', http_status_class: '2xx', count: 1 },
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.coverageGaps).toEqual([]);
    expect(report.edgeNonPost).toEqual({
      man: {},
      vps: {
        ingest_browser: { OPTIONS: 1 },
        releases: { GET: 1 },
      },
      unknown: {},
    });
    expect(report.edgeMissingMethodCount).toBe(0);
    expect(report.signOff.blockers).not.toContain('MAN_TRAFFIC_NONZERO');
    expect(report.signOff.eligible).toBe(true);
  });

  it('triggers global MAN_TRAFFIC_NONZERO blocker when non-POST (e.g. OPTIONS) hits man ingress', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'ops-safe.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    const timestamps = buildContinuousTimestamps(since, until, 5);
    const ingestAt = timestamps[0]!;
    const ingestBucket = new Date(Math.floor(Date.parse(ingestAt) / 60_000) * 60_000).toISOString();

    writeFileSync(
      logFile,
      [
        JSON.stringify(opsSafeRow({ at: ingestAt, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', method: 'POST', status: 202 })),
        JSON.stringify(opsSafeRow({ at: timestamps[1]!, host: 'man.thienuy.edu.vn', route_template: '/api/v1/ingest/browser', method: 'OPTIONS', status: 204 })),
        ...timestamps.slice(1).map((at) =>
          JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/health/:path*', method: 'GET', status: 200 }))
        ),
      ].join('\n') + '\n'
    );

    const report = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', logFile],
      {
        loadData: async () => ({
          provenanceRows: [
            { bucket: ingestBucket, route: 'ingest_server', ingress: 'vps', producer: baseInventory[0]!.producer, outcome: 'accepted', count: 1 },
          ],
          requestRows: [
            { bucket: ingestBucket, route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.edgeNonPost.man).toEqual({ ingest_browser: { OPTIONS: 1 } });
    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.signOff.blockers).toContain('MAN_TRAFFIC_NONZERO');
    expect(report.signOff.eligible).toBe(false);
  });

  it('ignores non-POST webhook rows (e.g. GET 403) in webhook counts and tracks them in edgeNonPost', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'ops-safe.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      inventoryFile,
      JSON.stringify({
        schemaVersion: 1,
        producers: [{ producer: 'webhook:zalo-bot', cohort: 'cohort-4', period: 'continuous' }],
      })
    );

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    const timestamps = buildContinuousTimestamps(since, until, 5);

    writeFileSync(
      logFile,
      [
        JSON.stringify(opsSafeRow({ at: timestamps[0]!, host: 'vps.thienuy.edu.vn', route_template: '/ops-hooks/zalo-bot', method: 'POST', status: 200 })),
        JSON.stringify(opsSafeRow({ at: timestamps[1]!, host: 'vps.thienuy.edu.vn', route_template: '/ops-hooks/zalo-bot', method: 'GET', status: 403 })),
        ...timestamps.slice(1).map((at) =>
          JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/health/:path*', method: 'GET', status: 200 }))
        ),
      ].join('\n') + '\n'
    );

    const report = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', logFile],
      {
        loadData: async () => ({ provenanceRows: [], requestRows: [], provenanceWriteFailureRows: [] }),
      }
    );

    expect(report.webhook.vps).toEqual({ '2xx': 1, '4xx': 0, '5xx': 0, edge_only: 0 });
    expect(report.edgeNonPost.vps).toEqual({ webhook: { GET: 1 } });
    const webhookProducer = report.producers.find((p) => p.producer === 'webhook:zalo-bot')!;
    expect(webhookProducer.counts.vps.accepted).toBe(1);
    expect(webhookProducer.counts.vps.rejected_4xx).toBe(0);
    expect(report.signOff.eligible).toBe(true);
  });

  it('preserves legacy behavior with a note when ops_safe rows omit method (log_events or legacy format)', () => {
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
        {
          message: JSON.stringify({
            at: '2026-12-02T01:00:05.000Z',
            host: 'vps.thienuy.edu.vn',
            route_template: '/api/v1/ingest/server',
            status: 202,
            upstream_status: '202',
          }),
        },
      ],
    });

    expect(report.edgeSource).toBe('log_events');
    expect(report.edgeMissingMethodCount).toBe(1);
    expect(report.edgeMethodNote).toContain('1');
    expect(report.flags).not.toContain('COVERAGE_GAP');
    expect(report.signOff.eligible).toBe(true);
  });
});

describe('OPS-REPORT-GAP-FLAG --max-ops-safe-gap-hours & topGaps', () => {
  function buildContinuousTimestamps(sinceIso: string, untilIso: string, stepHours = 4): string[] {
    const start = Date.parse(sinceIso);
    const end = Date.parse(untilIso);
    const stepMs = stepHours * 60 * 60 * 1_000;
    const result: string[] = [];
    for (let t = start + 15 * 60 * 1_000; t < end; t += stepMs) {
      result.push(new Date(t).toISOString());
    }
    const lastExpected = new Date(end - 15 * 60 * 1_000).toISOString();
    if (result[result.length - 1] !== lastExpected) result.push(lastExpected);
    return result;
  }

  function buildLogWithSingleGap(sinceIso: string, untilIso: string, gapStartIso: string, gapHours: number): string {
    const makeHealth = (at: string) =>
      JSON.stringify(opsSafeRow({ at, host: 'vps.thienuy.edu.vn', route_template: '/api/v1/health/:path*', status: 200 }));
    const ingestLine = JSON.stringify(
      opsSafeRow({ at: '2026-12-02T00:00:10.000Z', host: 'vps.thienuy.edu.vn', route_template: '/api/v1/ingest/server', status: 202 })
    );
    const gapStartMs = Date.parse(gapStartIso);
    const gapEndIso = new Date(gapStartMs + gapHours * 60 * 60 * 1_000).toISOString();
    const partA = buildContinuousTimestamps(sinceIso, gapStartIso, 4);
    const partB = buildContinuousTimestamps(gapEndIso, untilIso, 4);
    return (
      [
        ingestLine,
        ...partA.filter((at) => Date.parse(at) < gapStartMs).map(makeHealth),
        makeHealth(gapStartIso),
        makeHealth(gapEndIso),
        ...partB.filter((at) => Date.parse(at) > Date.parse(gapEndIso)).map(makeHealth),
      ].join('\n') + '\n'
    );
  }

  const baseLoadMock = async () => ({
    provenanceRows: [
      {
        bucket: '2026-12-02T00:00:00.000Z',
        route: 'ingest_server',
        ingress: 'vps',
        producer: baseInventory[0]!.producer,
        outcome: 'accepted',
        count: 1,
      },
    ],
    requestRows: [
      { bucket: '2026-12-02T00:00:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
    ],
    provenanceWriteFailureRows: [],
  });

  it('rejects invalid --max-ops-safe-gap-hours values (0, -1, 1.5, 49, abc, empty, missing) and accepts 1..48', () => {
    const baseArgs = [
      '--since',
      '2026-12-01T00:00:00.000Z',
      '--until',
      '2026-12-09T00:00:00.000Z',
      '--inventory',
      '/tmp/inv.json',
      '--out',
      '/tmp/out',
    ];

    const defaultParsed = parseProducerTrafficReportArgs(baseArgs);
    expect(defaultParsed.maxOpsSafeGapHours).toBe(6);
    expect(defaultParsed.maxOpsSafeGapHoursSource).toBe('default');

    expect(parseProducerTrafficReportArgs([...baseArgs, '--max-ops-safe-gap-hours', '1'])).toMatchObject({
      maxOpsSafeGapHours: 1,
      maxOpsSafeGapHoursSource: 'flag',
    });
    expect(parseProducerTrafficReportArgs([...baseArgs, '--max-ops-safe-gap-hours', '48'])).toMatchObject({
      maxOpsSafeGapHours: 48,
      maxOpsSafeGapHoursSource: 'flag',
    });

    for (const invalid of ['0', '-1', '1.5', '49', 'abc', '', '   ']) {
      expect(() =>
        parseProducerTrafficReportArgs([...baseArgs, '--max-ops-safe-gap-hours', invalid])
      ).toThrow(/--max-ops-safe-gap-hours/);
    }

    expect(() =>
      parseProducerTrafficReportArgs([...baseArgs, '--max-ops-safe-gap-hours'])
    ).toThrow(/--max-ops-safe-gap-hours requires a value/);
  });

  it('blocks a 7h gap with default 6h threshold and records threshold metadata with source=default', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'gap-7h.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    writeFileSync(logFile, buildLogWithSingleGap(since, until, '2026-12-03T01:00:00.000Z', 7));

    const report = await runProducerTrafficReportCli(
      ['--since', since, '--until', until, '--inventory', inventoryFile, '--out', outDir, '--ops-safe-log', logFile],
      { loadData: baseLoadMock }
    );

    expect(report.maxOpsSafeGapHours).toBe(6);
    expect(report.maxOpsSafeGapHoursSource).toBe('default');
    expect(report.opsSafeCoverage).toMatchObject({
      maxAllowedGapMs: 6 * 60 * 60 * 1_000,
      maxAllowedGapHours: 6,
      maxAllowedGapSource: 'default',
      reasons: ['INTERNAL_GAP_EXCEEDS_MAX'],
    });
    expect(report.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(report.signOff.eligible).toBe(false);
  });

  it('allows a 7h gap with --max-ops-safe-gap-hours 8, blocks a 9h gap, and preserves 1h start/end slack', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const log7h = join(dir, 'gap-7h.log');
    const log9h = join(dir, 'gap-9h.log');
    const logLateStart = join(dir, 'late-start.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-09T00:00:00.000Z';
    writeFileSync(log7h, buildLogWithSingleGap(since, until, '2026-12-03T01:00:00.000Z', 7));
    writeFileSync(log9h, buildLogWithSingleGap(since, until, '2026-12-03T01:00:00.000Z', 9));
    writeFileSync(
      logLateStart,
      buildLogWithSingleGap('2026-12-01T01:10:00.000Z', until, '2026-12-03T01:00:00.000Z', 4)
    );

    const pass7h = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        log7h,
        '--max-ops-safe-gap-hours',
        '8',
      ],
      { loadData: baseLoadMock }
    );
    expect(pass7h.maxOpsSafeGapHours).toBe(8);
    expect(pass7h.maxOpsSafeGapHoursSource).toBe('flag');
    expect(pass7h.opsSafeCoverage).toMatchObject({
      maxAllowedGapMs: 8 * 60 * 60 * 1_000,
      maxAllowedGapHours: 8,
      maxAllowedGapSource: 'flag',
      reasons: [],
    });
    expect(pass7h.signOff.blockers).toEqual([]);
    expect(pass7h.signOff.eligible).toBe(true);

    const fail9h = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        log9h,
        '--max-ops-safe-gap-hours',
        '8',
      ],
      { loadData: baseLoadMock }
    );
    expect(fail9h.opsSafeCoverage).toMatchObject({
      maxAllowedGapHours: 8,
      maxAllowedGapSource: 'flag',
      reasons: ['INTERNAL_GAP_EXCEEDS_MAX'],
    });
    expect(fail9h.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(fail9h.signOff.eligible).toBe(false);

    const failLateStart = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--ops-safe-log',
        logLateStart,
        '--max-ops-safe-gap-hours',
        '8',
      ],
      { loadData: baseLoadMock }
    );
    expect(failLateStart.opsSafeCoverage?.reasons).toContain('START_GAP_EXCEEDS_TOLERANCE');
    expect(failLateStart.signOff.blockers).toContain('OPS_SAFE_COVERAGE_GAP');
    expect(failLateStart.signOff.eligible).toBe(false);
  });

  it('reports top-5 largest gaps in descending order with from/to/minutes and no raw line content', async () => {
    const dir = tempDir();
    const inventoryFile = join(dir, 'inventory.json');
    const outDir = join(dir, 'out');
    const logFile = join(dir, 'top-gaps.log');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(inventoryFile, JSON.stringify({ schemaVersion: 1, producers: [baseInventory[0]!] }));

    const since = '2026-12-01T00:00:00.000Z';
    const until = '2026-12-02T00:00:00.000Z';
    const secretMarker = 'GAP_TEST_SECRET_PAYLOAD_SHOULD_NOT_LEAK';
    // Construct timestamps with 7 distinct consecutive gaps: 30m, 420m, 60m, 167.5m, 300m, 120m, 240m
    const timestamps = [
      '2026-12-01T00:10:00.000Z',
      '2026-12-01T00:40:00.000Z', // 30m
      '2026-12-01T07:40:00.000Z', // 420m (#1)
      '2026-12-01T08:40:00.000Z', // 60m
      '2026-12-01T11:27:30.000Z', // 167.5m (#4)
      '2026-12-01T16:27:30.000Z', // 300m (#2)
      '2026-12-01T18:27:30.000Z', // 120m (#5)
      '2026-12-01T22:27:30.000Z', // 240m (#3)
      '2026-12-01T23:30:00.000Z', // 62.5m
    ];
    const rows = timestamps.map((at, idx) =>
      JSON.stringify({
        ...opsSafeRow({
          at,
          host: 'vps.thienuy.edu.vn',
          route_template: idx === 0 ? '/api/v1/ingest/server' : '/api/v1/health/:path*',
          status: idx === 0 ? 202 : 200,
        }),
        extra_note: secretMarker,
      })
    );
    writeFileSync(logFile, rows.join('\n') + '\n');

    const report = await runProducerTrafficReportCli(
      [
        '--since',
        since,
        '--until',
        until,
        '--inventory',
        inventoryFile,
        '--out',
        outDir,
        '--min-days',
        '1',
        '--ops-safe-log',
        logFile,
        '--max-ops-safe-gap-hours',
        '8',
      ],
      {
        loadData: async () => ({
          provenanceRows: [
            {
              bucket: '2026-12-01T00:10:00.000Z',
              route: 'ingest_server',
              ingress: 'vps',
              producer: baseInventory[0]!.producer,
              outcome: 'accepted',
              count: 1,
            },
          ],
          requestRows: [
            { bucket: '2026-12-01T00:10:00.000Z', route: 'ingest_server', ingress: 'vps', http_status_class: '2xx', count: 1 },
          ],
          provenanceWriteFailureRows: [],
        }),
      }
    );

    expect(report.signOff.eligible).toBe(true);
    expect(report.opsSafeCoverage?.topGaps).toEqual([
      {
        from: '2026-12-01T00:40:00.000Z',
        to: '2026-12-01T07:40:00.000Z',
        minutes: 420,
      },
      {
        from: '2026-12-01T11:27:30.000Z',
        to: '2026-12-01T16:27:30.000Z',
        minutes: 300,
      },
      {
        from: '2026-12-01T18:27:30.000Z',
        to: '2026-12-01T22:27:30.000Z',
        minutes: 240,
      },
      {
        from: '2026-12-01T08:40:00.000Z',
        to: '2026-12-01T11:27:30.000Z',
        minutes: 167.5,
      },
      {
        from: '2026-12-01T16:27:30.000Z',
        to: '2026-12-01T18:27:30.000Z',
        minutes: 120,
      },
    ]);
    expect(JSON.stringify(report.opsSafeCoverage)).not.toContain(secretMarker);
  });
});
