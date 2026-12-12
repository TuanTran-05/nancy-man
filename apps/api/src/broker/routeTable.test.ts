import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BROKER_DEFAULT_MAX_BODY_BYTES, BROKER_ROUTES, matchBrokerRoute } from './routeTable.js';

const FIXTURE_PATH = join(process.cwd(), 'packages/contracts/src/opsConsoleRoutes.json');
type FixtureEntry = {
  method: string;
  pattern: string;
  suffix: string;
  mutation: boolean;
  stream?: boolean;
  maxBodyBytes?: number;
  grantHeader?: boolean;
};
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as FixtureEntry[];

describe('BROKER_ROUTES', () => {
  it('mirrors the shared fixture (the BFF ALLOWLIST pairs) one to one', () => {
    expect(
      BROKER_ROUTES.map((entry) => ({
        method: entry.method,
        pattern: entry.pattern.source,
        suffix: entry.suffix,
        mutation: entry.mutation,
        maxBodyBytes: entry.maxBodyBytes,
        ...(entry.grantHeader === undefined ? {} : { grantHeader: entry.grantHeader }),
        ...(entry.stream === undefined ? {} : { stream: entry.stream })
      }))
    ).toEqual(
      fixture.map((entry) => ({
        method: entry.method,
        pattern: new RegExp(entry.pattern).source,
        suffix: entry.suffix,
        mutation: entry.mutation,
        maxBodyBytes: entry.maxBodyBytes ?? BROKER_DEFAULT_MAX_BODY_BYTES,
        ...(entry.grantHeader === undefined ? {} : { grantHeader: entry.grantHeader }),
        ...(entry.stream === undefined ? {} : { stream: entry.stream })
      }))
    );
  });

  it('the fixture is the byte-identical copy Platform pins (sha256)', () => {
    expect(createHash('sha256').update(readFileSync(FIXTURE_PATH)).digest('hex')).toBe(
      '8198b539c0b0670fbebb03a56fdc36cf2f2e27defeb4facd2ff75c61cd5eb7ab'
    );
  });

  it('marks every GET as read and allows explicit read-only POST routes', () => {
    for (const entry of BROKER_ROUTES) {
      if (entry.method === 'GET' && entry.suffix !== 'variables') expect(entry.mutation, entry.suffix).toBe(false);
      if (entry.mutation && entry.method === 'GET') expect(entry.suffix).toBe('variables');
    }
    expect(BROKER_ROUTES.find((entry) => entry.suffix === 'logs/query')?.mutation).toBe(false);
    expect(BROKER_ROUTES.filter((entry) => entry.grantHeader).map((entry) => entry.suffix)).toEqual([
      'database/pii-reveal',
      'sql/read-preview',
      'variables',
      'config-changes/:changeId/apply'
    ]);
    expect(BROKER_ROUTES.find((entry) => entry.suffix === 'variables')?.mutation).toBe(true);
  });

  it('matches by method and path, reports a method mismatch, refuses the rest', () => {
    expect(matchBrokerRoute('GET', 'logs/coverage')).toMatchObject({
      kind: 'match',
      entry: { suffix: 'logs/coverage', mutation: false }
    });
    expect(matchBrokerRoute('GET', 'issues/abc_1-2')).toMatchObject({
      kind: 'match',
      entry: { suffix: 'issues/:issueId' }
    });
    expect(matchBrokerRoute('DELETE', 'zalo/link')).toMatchObject({ kind: 'match' });
    expect(matchBrokerRoute('POST', 'zalo/link')).toEqual({
      kind: 'method-not-allowed',
      allow: ['GET', 'DELETE']
    });
    expect(matchBrokerRoute('GET', 'issues/a/b')).toEqual({ kind: 'not-found' });
    expect(matchBrokerRoute('GET', '../issues')).toEqual({ kind: 'not-found' });
  });
});
