import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./om53-cohort1-plan.sh', import.meta.url));

describe('om53-cohort1-plan.sh', () => {
  it('prints the 5 env updates, 7 unit restarts, browser man safeguard, health/canary checks, and rollback without mutating state', () => {
    const res = spawnSync('bash', [script], { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);

    for (const expected of [
      '/etc/edutrack-ops/config-agent.env',
      '/etc/edutrack-ops/sql-worker.env',
      '/etc/edutrack-ops/collector.env',
      '/etc/edutrack-ops/web.env',
      '/etc/edutrack-ops/api.env',
      'ops-config-agent.service',
      'edutrack-ops-sql-worker.service',
      'edutrack-ops-collector.service',
      'edutrack-ops-web.service',
      'edutrack-ops-api.service',
      'edutrack-ops-processor.service',
      'edutrack-ops-notifier.service',
      'OPS_TELEMETRY_INGEST_URL=https://vps.thienuy.edu.vn/api/v1/ingest/server',
      'VITE_OPS_BROWSER_INGEST_URL=https://man.thienuy.edu.vn/api/v1/ingest/browser',
      'http://127.0.0.1:3100/healthz',
      'https://vps.thienuy.edu.vn/api/v1/health',
      'telemetry-canary.js',
      'OPS_TELEMETRY_INGEST_URL=https://man.thienuy.edu.vn/api/v1/ingest/server',
      'Rollback'
    ]) {
      expect(res.stdout).toContain(expected);
    }
  });
});
