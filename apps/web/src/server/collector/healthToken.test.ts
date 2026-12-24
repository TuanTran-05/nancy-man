import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MonitorSample } from '../../shared/models.js';
import { readHealthToken } from './healthToken.js';
import { evaluateMonitor } from './statusMachine.js';

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('health probe token credential', () => {
  it('trims the installed file and yields nothing when it is absent', () => {
    directory = mkdtempSync(join(tmpdir(), 'ops-health-token-'));
    const file = join(directory, 'token');
    writeFileSync(file, `${'b'.repeat(64)}\n`);
    expect(readHealthToken(file)).toBe('b'.repeat(64));
    expect(readHealthToken(join(directory, 'absent'))).toBeUndefined();
  });
});

describe('identity-missing escalation', () => {
  const sample = (errorCode: string | null, second: number): MonitorSample => ({
    monitor: 'app_health',
    level:
      errorCode === null
        ? 'healthy'
        : errorCode === 'app_identity_missing'
          ? 'warning'
          : 'critical',
    observedAt: new Date(second * 1000).toISOString(),
    latencyMs: 1,
    details: { probeOk: errorCode !== 'app_health_unreachable' },
    errorCode
  });
  const replay = (codes: Array<string | null>) => {
    const history: MonitorSample[] = [];
    return codes.map((code, index) => {
      const current = sample(code, index);
      const evaluation = evaluateMonitor(history, current);
      history.push({
        ...current,
        details: {
          ...current.details,
          effectiveLevel: evaluation.level,
          conditionHealthy: evaluation.conditionHealthy
        }
      });
      return evaluation;
    });
  };

  it('opens a warning, never a critical outage, and recovers after two good samples', () => {
    const results = replay([
      null,
      'app_identity_missing',
      'app_identity_missing',
      'app_identity_missing',
      null,
      null
    ]);
    expect(results.map((item) => item.level)).toEqual([
      'healthy',
      'unknown',
      'warning',
      'warning',
      'warning',
      'healthy'
    ]);
    expect(results[2].dedupeKey).toBe('app_health:app_identity_missing');
    expect(results[5].transition).toBe('recovered');
  });

  it('still escalates a real outage to critical', () => {
    const results = replay(['app_identity_missing', 'app_health_unreachable']);
    expect(results[1].level).toBe('critical');
  });
});
