import { describe, expect, it } from 'vitest';

import {
  recordIngestProvenance,
  recordIngestRequest,
  resolveIngestIngress
} from './ingestProvenance.js';

describe('ingest provenance', () => {
  it('increments item counts in the UTC minute bucket with the requested count', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const database = {
      query: async (sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        return { rows: [] };
      }
    };

    await recordIngestProvenance(database, {
      route: 'ingest_server',
      ingress: 'vps',
      producer: 'client:client-id/edutrack-api',
      outcome: 'duplicate',
      at: new Date('2026-12-12T03:04:59.999Z'),
      n: 3
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('INSERT INTO ingest_provenance_minute');
    expect(calls[0]?.sql).toContain('count = ingest_provenance_minute.count + EXCLUDED.count');
    expect(calls[0]?.parameters).toEqual([
      new Date('2026-12-12T03:04:00.000Z'),
      'ingest_server',
      'vps',
      'client:client-id/edutrack-api',
      'duplicate',
      3
    ]);
  });

  it('counts each finished HTTP request once by the actual status class', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const database = {
      query: async (sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        return { rows: [] };
      }
    };

    await recordIngestRequest(database, {
      route: 'ingest_server_batch',
      ingress: 'man',
      httpStatus: 207,
      at: new Date('2026-12-12T03:04:59.999Z')
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('INSERT INTO ingest_request_minute');
    expect(calls[0]?.parameters).toEqual([
      new Date('2026-12-12T03:04:00.000Z'),
      'ingest_server_batch',
      'man',
      '2xx'
    ]);
  });

  it('trusts X-Ops-Ingress only from a loopback nginx peer', () => {
    expect(resolveIngestIngress({ peerAddress: '127.0.0.1', forwardedIngress: 'man' })).toBe('man');
    expect(resolveIngestIngress({ peerAddress: '127.0.0.1', forwardedIngress: 'vps' })).toBe('vps');
    expect(resolveIngestIngress({ peerAddress: '127.0.0.1', forwardedIngress: undefined })).toBe(
      'loopback'
    );
    expect(resolveIngestIngress({ peerAddress: '203.0.113.4', forwardedIngress: 'vps' })).toBe(
      'unknown'
    );
  });
});
