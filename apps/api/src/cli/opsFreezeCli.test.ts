import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { runOpsFreezeCli, type FreezeReleaseCandidate, type OpsFreezeControl } from './opsFreezeCli.js';

const candidate: FreezeReleaseCandidate = { kind: 'active-release' };

function harness(overrides: Partial<OpsFreezeControl> = {}) {
  const output: string[] = [];
  const control: OpsFreezeControl = {
    set: vi.fn(async () => undefined),
    read: vi.fn(async () => ({ enabled: true, activeReservations: 0, fenceVerified: true })),
    preflight: vi.fn(async () => ({ allowed: true })),
    ...overrides
  };
  const io = { stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(line) };
  return { control, output, io };
}

describe('runOpsFreezeCli', () => {
  it('freezeOnDoesNotClaimSuccessWhenSetIsAmbiguous', async () => {
    const { control, output, io } = harness({
      set: vi.fn(async () => {
        throw new Error('ambiguous database result');
      })
    });

    const code = await runOpsFreezeCli({
      mode: 'on', reason: 'incident response', operatorId: 'operator-1', control, signal: new AbortController().signal
    }, io);

    expect(code).toBe(5);
    expect(output.some((line) => line.startsWith('freeze on'))).toBe(false);
  });

  it('freezeOnRequiresCompatibilityAndFencePreflightBeforeChangingTheFlag', async () => {
    const { control, io } = harness({
      preflight: vi.fn(async () => ({ allowed: false, reason: 'FREEZE_COMPATIBILITY_FLOOR' }))
    });

    const code = await runOpsFreezeCli({
      mode: 'on', reason: 'incident response', operatorId: 'operator-1', control, signal: new AbortController().signal
    }, io);

    expect(code).toBe(4);
    expect(control.preflight).toHaveBeenCalledWith(candidate);
    expect(control.set).not.toHaveBeenCalled();
  });

  it('freezeRaceRejectsClaimOrCountsItUntilCompletion', async () => {
    const { control, output, io } = harness({
      read: vi.fn(async () => ({ enabled: true, activeReservations: 1, fenceVerified: true }))
    });

    const code = await runOpsFreezeCli({
      mode: 'on', reason: 'incident response', operatorId: 'operator-1', control, signal: new AbortController().signal
    }, io);

    expect(code).toBe(0);
    expect(output.join('\n')).toContain('activeReservations=1');
    expect(output.join('\n')).not.toContain('drained');
  });

  it('freezeOffRequiresCompatibilityAndFencePreflightBeforeChangingTheFlag', async () => {
    const { control, output, io } = harness({
      preflight: vi.fn(async () => ({ allowed: false, reason: 'FREEZE_COMPATIBILITY_FLOOR' }))
    });

    const code = await runOpsFreezeCli({
      mode: 'off', reason: 'recovery complete', operatorId: 'operator-1', control, signal: new AbortController().signal
    }, io);

    expect(code).toBe(4);
    expect(control.preflight).toHaveBeenCalledWith(candidate);
    expect(control.set).not.toHaveBeenCalled();
    expect(output.join('\n')).toContain('FREEZE_COMPATIBILITY_FLOOR');
  });

  it('verifies every active man/vps proxy block and requires the vps proxy block', async () => {
    const { verifyFreezeFenceConfig } = await import('./opsFreezeCli.js');
    const guarded = `
      server { server_name man.thienuy.edu.vn; include /etc/nginx/edutrack-freeze.d/*.conf; location / { proxy_pass http://127.0.0.1:3100; } }
      server { server_name vps.thienuy.edu.vn; include /etc/nginx/edutrack-freeze.d/*.conf; location / { proxy_pass http://127.0.0.1:3000; } }
      server { server_name static.example.test; location / { proxy_pass http://127.0.0.1:80; } }
    `;
    expect(verifyFreezeFenceConfig(guarded)).toBe(true);
    expect(verifyFreezeFenceConfig(guarded.replace('server_name vps.thienuy.edu.vn; include /etc/nginx/edutrack-freeze.d/*.conf;', 'server_name vps.thienuy.edu.vn;'))).toBe(false);
    expect(verifyFreezeFenceConfig(guarded.replaceAll('server_name vps.thienuy.edu.vn;', 'server_name retired.example.test;'))).toBe(false);
  });

  it('passes frozen webhook traffic only when a compatible freeze handler is verified', () => {
    const guard = readFileSync(
      fileURLToPath(new URL('../../../../deploy/ops/nginx/freeze-guard.conf', import.meta.url)),
      'utf8'
    );
    expect(guard).toContain('if (-f /run/edutrack-ops/freeze-fence-verified)');
    expect(guard).toMatch(/\^1:POST:\/api\/zalo-bot\/webhook\$/u);
    expect(guard).toMatch(/if \(\$ops_freeze_zalo_webhook_safe = "1:1"\)/u);
    expect(guard).toContain('set $ops_freeze_block 0;');
  });

  it('freezeOffKeepsTheFlagOnUntilReservationsDrain', async () => {
    const { control, output, io } = harness({
      read: vi.fn(async () => ({ enabled: true, activeReservations: 2, fenceVerified: true }))
    });

    const code = await runOpsFreezeCli({
      mode: 'off', reason: 'recovery complete', operatorId: 'operator-1', control, signal: new AbortController().signal
    }, io);

    expect(code).toBe(1);
    expect(control.set).not.toHaveBeenCalled();
    expect(output.join('\n')).toContain('reservations');
  });
});
