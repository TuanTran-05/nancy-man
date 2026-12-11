import { describe, expect, it } from 'vitest';

import { opsMigrationManifest, opsMigrationTrustRoot } from './migrationManifest.js';

const sqlOf = (id: string) => opsMigrationManifest.find((migration) => migration.id === id)?.sql;

const FLAGS = [
  'console_read',
  'workflow_write',
  'log_ingest',
  'log_reader',
  'log_export',
  'release_metadata',
  'retention_purge',
  'alert_sender_pg',
  'alert_sender_sqlite_v2',
  'totp',
  'reveal_pii',
  'reveal_variables',
  'config_apply',
  'sql_read_preview',
  'sql_write'
];

describe('OM-13 migrations 0026-0028 registration', () => {
  it('pins 0026, 0027 and 0028 after 0025 in the trust root', () => {
    expect(
      opsMigrationTrustRoot.filter(({ id }) => id >= '0025' && id < '0029').map(({ id }) => id)
    ).toEqual([
      '0025_realtime_metric_dedup_partition_lock',
      '0026_platform_identity_foundation',
      '0027_dual_principal_actors',
      '0028_audit_ledger_v2'
    ]);
  });

  it('0026 creates nonces, flags (15 keys, all false) and platform staff identities', () => {
    const sql = sqlOf('0026_platform_identity_foundation')!;
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ops_assertion_nonces');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ops_feature_flags');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS platform_staff_identities');
    for (const flag of FLAGS) expect(sql).toContain(`'${flag}'`);
    expect(sql).toContain('ON CONFLICT (key) DO NOTHING');
  });

  it('0027 and 0028 constraint names fit in 63 bytes (PostgreSQL silently truncates longer ones)', () => {
    for (const id of ['0027_dual_principal_actors', '0028_audit_ledger_v2']) {
      const names = [...sqlOf(id)!.matchAll(/ADD CONSTRAINT\s+([A-Za-z0-9_]+)/giu)].map(
        (match) => match[1]!
      );
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) expect(Buffer.byteLength(name), name).toBeLessThanOrEqual(63);
    }
  });

  it('0027 adds the principal triple to every actor table and never drops history', () => {
    const sql = sqlOf('0027_dual_principal_actors')!;
    for (const prefix of [
      'actor',
      'assigned',
      'declared_by',
      'linked_by',
      'blocked_actor',
      'acknowledged_actor',
      'cleared_actor'
    ]) {
      expect(sql).toContain(`${prefix}_kind`);
      expect(sql).toContain(`${prefix}_platform_uid`);
      expect(sql).toContain(`${prefix}_session_ref`);
    }
    expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/iu);
  });

  it('0028 adds audit format_version and actor columns', () => {
    const sql = sqlOf('0028_audit_ledger_v2')!;
    expect(sql).toContain('format_version smallint NOT NULL DEFAULT 1');
    expect(sql).toContain('actor_kind');
    expect(sql).toContain('actor_platform_uid');
  });
});
