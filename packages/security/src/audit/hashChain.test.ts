import { describe, expect, it } from 'vitest';

import { canonicalizeAuditPayload, createAuditEntryHash, createAuditEntryHashV2 } from './hashChain.js';

describe('audit hash chain', () => {
  it('canonicalizes nested audit metadata independent of object insertion order', () => {
    expect(
      canonicalizeAuditPayload({
        subject: { id: 'SQL_123', kind: 'sql_execution' },
        action: 'sql.previewed',
        metadata: { rowCount: 2, truncated: false }
      })
    ).toBe(
      '{"action":"sql.previewed","metadata":{"rowCount":2,"truncated":false},"subject":{"id":"SQL_123","kind":"sql_execution"}}'
    );
  });

  it('binds each entry to the previous hash and canonical payload', () => {
    const payload = { action: 'sql.previewed', subjectId: 'SQL_123' };
    const first = createAuditEntryHash({ previousHash: null, payload });
    const second = createAuditEntryHash({ previousHash: first, payload });

    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toMatch(/^[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
    expect(
      createAuditEntryHash({ previousHash: first, payload: { ...payload, subjectId: 'SQL_124' } })
    ).not.toBe(second);
  });
});

describe('audit hash chain v2 (OM-13)', () => {
  const payload = { action: 'sql.previewed', subjectId: 'SQL_123' };

  it('v2 entry hash covers actor kind and id', () => {
    const asUser = createAuditEntryHashV2({
      previousHash: null,
      payload,
      actor: { kind: 'ops_user', id: 'u1' }
    });
    const asStaff = createAuditEntryHashV2({
      previousHash: null,
      payload,
      actor: { kind: 'platform_staff', id: 'u1' }
    });
    const otherId = createAuditEntryHashV2({
      previousHash: null,
      payload,
      actor: { kind: 'ops_user', id: 'u2' }
    });
    expect(asUser).toMatch(/^[a-f0-9]{64}$/);
    expect(asStaff).not.toBe(asUser);
    expect(otherId).not.toBe(asUser);
  });

  it('v2 hash is createAuditEntryHash over the payload plus formatVersion and actor', () => {
    expect(
      createAuditEntryHashV2({ previousHash: null, payload, actor: { kind: 'ops_user', id: null } })
    ).toBe(
      createAuditEntryHash({
        previousHash: null,
        payload: { ...payload, formatVersion: 2, actor: { kind: 'ops_user', id: null } }
      })
    );
  });
});
