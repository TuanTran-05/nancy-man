import { describe, expect, it } from 'vitest';
import { probeApp } from './healthProbe.js';

describe('loopback application probes', () => {
  it('uses only the fixed loopback liveness route and a bounded request', async () => {
    let requested = '';
    const sample = await probeApp(
      {
        appUrl: 'http://127.0.0.1:3000',
        fetchImpl: async (input) => {
          requested = String(input);
          return new Response(JSON.stringify({ status: 'ok', release: 'abc-1' }), { status: 200 });
        }
      },
      'liveness',
      new Date('2026-08-23T00:00:00Z')
    );
    expect(requested).toBe('http://127.0.0.1:3000/api/v1/liveness');
    expect(sample).toMatchObject({
      monitor: 'app_liveness',
      level: 'healthy',
      details: { probeOk: true, release: 'abc-1' }
    });
  });

  it('never probes a public URL and sanitizes failures', async () => {
    let called = false;
    const sample = await probeApp(
      {
        appUrl: 'http://example.com',
        fetchImpl: async () => {
          called = true;
          return new Response();
        }
      },
      'health'
    );
    expect(called).toBe(false);
    expect(sample).toMatchObject({
      level: 'critical',
      errorCode: 'app_non_loopback_url',
      details: {}
    });
  });
});

const TOKEN = 'a'.repeat(64);

describe('internal platform health listener (S3 W3c)', () => {
  const run = async (
    healthToken: string | undefined,
    body: unknown,
    status = 200,
    kind: 'liveness' | 'health' = 'health'
  ) => {
    let requested = '';
    let init: RequestInit | undefined;
    const sample = await probeApp(
      {
        appUrl: 'http://127.0.0.1:3000',
        internal: { token: healthToken },
        fetchImpl: async (input, requestInit) => {
          requested = String(input);
          init = requestInit;
          return new Response(JSON.stringify(body), { status });
        }
      },
      kind
    );
    return { sample, requested, init };
  };

  it('targets the pinned loopback listener with the token and refuses redirects', async () => {
    const { sample, requested, init } = await run(TOKEN, {
      status: 'ok',
      release: 'abc-1',
      checks: { postgres: 'connected' }
    });
    expect(requested).toBe('http://127.0.0.1:3001/api/v1/health');
    expect(init?.headers).toMatchObject({ 'x-edutrack-health-token': TOKEN });
    expect(init?.redirect).toBe('error');
    expect(sample).toMatchObject({
      level: 'healthy',
      errorCode: null,
      details: { probeOk: true, release: 'abc-1', postgres: 'ok' }
    });
    expect(JSON.stringify(sample)).not.toContain(TOKEN);
  });

  it.each(['liveness', 'health'] as const)(
    'warns on a 200 %s response without release identity',
    async (kind) => {
      const { sample } = await run(TOKEN, { success: true, status: 'ok' }, 200, kind);
      expect(sample).toMatchObject({
        level: 'warning',
        errorCode: 'app_identity_missing',
        details: { probeOk: true }
      });
    }
  );

  it.each([undefined, 'short', `${TOKEN}\nx-other: 1`])(
    'sends no header for a missing or malformed token',
    async (token) => {
      const { sample, init } = await run(token, { status: 'ok' });
      expect(init?.headers).not.toHaveProperty('x-edutrack-health-token');
      expect(sample).toMatchObject({ level: 'warning', errorCode: 'app_identity_missing' });
    }
  );

  it('stays critical on a degraded internal response and never falls back to public', async () => {
    const { sample, requested } = await run(TOKEN, { status: 'degraded' }, 503);
    expect(requested).toContain(':3001/');
    expect(sample).toMatchObject({ level: 'critical', errorCode: 'app_health_unreachable' });
  });
});
