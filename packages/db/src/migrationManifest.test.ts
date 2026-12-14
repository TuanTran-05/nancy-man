import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  loadOpsMigrationManifest,
  opsMigrationManifest,
  opsMigrationTrustRoot
} from './migrationManifest.js';

const expectedTrustRoot = [
  [
    '0001_ops_foundation',
    '0001_ops_foundation.sql',
    '0e303858d2091d0f1375d2ee211062091919b8365b8e1a075173b959a780e942'
  ],
  [
    '0002_error_operations',
    '0002_error_operations.sql',
    '1df63ed69d64e3b3449dcb1c404ffd6abae18d92a1178759aa73772c410a1619'
  ],
  [
    '0003_ingest_processing_state',
    '0003_ingest_processing_state.sql',
    '10292c2e3be2d30395cfc76ff0cd55828e8d8d3b0074519f9ef9a1786d3cecb3'
  ],
  [
    '0004_error_source_extensions',
    '0004_error_source_extensions.sql',
    '676198a75e43996ea2010b60368828bd533e46adb253cc4ad0dfa3b51f94ad40'
  ],
  [
    '0005_error_issue_affected_users',
    '0005_error_issue_affected_users.sql',
    '3ab43ebc57fe064f6bd2c7c289bf16304ff9a5ac2485e1fc563902738c7c892a'
  ],
  [
    '0006_release_publishers',
    '0006_release_publishers.sql',
    '66905b9dea2aefdac765ed45b09c8aae65919079f0dd194556e867f5cf23bcc6'
  ],
  [
    '0007_ingest_nonces',
    '0007_ingest_nonces.sql',
    'cf7ffd2a09ff6d72a084979eeef76173617a64a0628132be837b3a004702c829'
  ],
  [
    '0008_ingest_rate_limits',
    '0008_ingest_rate_limits.sql',
    '91474dde1a011d14ed1ced29afa1c0a9187ae3b3182866f0589c41fbace9b346'
  ],
  [
    '0009_alert_delivery_outbox',
    '0009_alert_delivery_outbox.sql',
    '5e517e7c2a1da9a930182d9715055c3e28fde0b0e0d485cb3c0f00ff2a1eebc8'
  ],
  [
    '0010_ops_login_challenges',
    '0010_ops_login_challenges.sql',
    'f200e35a60f5d885232df568e1a0ff29b018ae85bb41c57c00ea01bdd9326891'
  ],
  [
    '0011_ops_mfa_enrollment_tokens',
    '0011_ops_mfa_enrollment_tokens.sql',
    '2de81af62f5aff331aab88456f6b19eee4d4fe66ef052ea20cfa7d27872a9629'
  ],
  [
    '0012_sql_execution_audit',
    '0012_sql_execution_audit.sql',
    'aaa2a9a6e4d7776ccb8099a78d687af748288a29680b79c4c97184ccf70f1f1d'
  ],
  [
    '0013_sql_session_elevations',
    '0013_sql_session_elevations.sql',
    'ad11197d1d48df1e4df5f7cc719fc57cc7e3827d60fd799ff282b242cfba7a5a'
  ],
  [
    '0014_ops_account_administration',
    '0014_ops_account_administration.sql',
    '3ca78b98b51979767355df5d148222c28b6e9ba3fa75aeb7ead2574c87617cca'
  ],
  [
    '0015_ops_secret_elevations',
    '0015_ops_secret_elevations.sql',
    'e6619cd336f43265cce3dca9b846fae2f03e5700f8f50581afe2eb68862dc020'
  ],
  [
    '0016_ops_secret_elevation_reuse',
    '0016_ops_secret_elevation_reuse.sql',
    '992c741ba83a9fa03028c475494c5c1b4e514ed945c939dcb8d94d1bf3bce98c'
  ],
  [
    '0017_ops_config_changes',
    '0017_ops_config_changes.sql',
    '494a2d02909e3c6b7bdf401d585f36057285e2ebaf4843893ef8faf0d270bcd9'
  ],
  [
    '0018_ops_config_application_blocks_partial_unique',
    '0018_ops_config_application_blocks_partial_unique.sql',
    '848472343435a458ac9e1b65472a5bcc6c9944703a55536f8eeb327bb3781f91'
  ],
  [
    '0019_ops_runtime_telemetry_ingest_client',
    '0019_ops_runtime_telemetry_ingest_client.sql',
    'f7e025047a96df667c02ec7ee111d52139a7233089dfa94630f6701ad5910fbe'
  ],
  [
    '0020_ingest_processing_completed_at',
    '0020_ingest_processing_completed_at.sql',
    'd329c6564c436bf6d14bfcba2b3e61de23ac340eaf6c6d281d47334853b206ac'
  ],
  [
    '0021_telemetry_source_clients',
    '0021_telemetry_source_clients.sql',
    'df9008b87cbaad7026ec7633cecbdb2f5f9f60f4fa6403631edc47c57c01d3d3'
  ],
  [
    '0022_database_pii_reveal',
    '0022_database_pii_reveal.sql',
    '17dc3ce27e9084e767ab4abddb0baf8660ed2331451207978be85db8ab49563b'
  ],
  [
    '0023_database_pii_grant_binding',
    '0023_database_pii_grant_binding.sql',
    '2e9fe30ee37ae1fc358b9b8700c3968226ccd69e265ce3a3e67820478771efb6'
  ],
  [
    '0024_realtime_browser_metrics',
    '0024_realtime_browser_metrics.sql',
    '866ba5c72b375d387b7723cc44bffe4e4c03f3c1b6a5a7cd22feec1e8de66407'
  ],
  [
    '0025_realtime_metric_dedup_partition_lock',
    '0025_realtime_metric_dedup_partition_lock.sql',
    '1080b132c411bb3316eef622909fd8ef3ed19cb6790d417ac2eeac39c2ebdf5d'
  ],
  [
    '0026_platform_identity_foundation',
    '0026_platform_identity_foundation.sql',
    'c7c05bddd30d1810bef90ca477f91eaa1528a7ca7bee70e6d4670fd15aa0dde6'
  ],
  [
    '0027_dual_principal_actors',
    '0027_dual_principal_actors.sql',
    'e06fae9740d298982b234f1e685184bd7fa8ff47a4ef1e9fad617d2efa36a666'
  ],
  [
    '0028_audit_ledger_v2',
    '0028_audit_ledger_v2.sql',
    '927ccc92edab51937883da08dee841479ad4bbeb2ba4ceb8868f8ddc99d09544'
  ],
  [
    '0029_privileged_reservations',
    '0029_privileged_reservations.sql',
    '7193990343ee231e4cfe6b0a2d1dbae47c4ad8fd5b90ee1cbd13ffa22beec8b1'
  ],
  [
    '0030_ops_log_store',
    '0030_ops_log_store.sql',
    'da9185106e6acb755432272a41d4bce8b89dfa7f31988e07ae644aeb7d232c4b'
  ],
  [
    '0031_ops_log_quota',
    '0031_ops_log_quota.sql',
    'f165262d2cc886f717d4e415c41ba2d1856ba371e00bb858764901731d4ec351'
  ],
  [
    '0032_ops_schema_admission',
    '0032_ops_schema_admission.sql',
    'ca792ea66f887395c03be0901e391a0f8ed782f7f538788db140507bb8fbe711'
  ],
  [
    '0033_ops_error_daily_expand',
    '0033_ops_error_daily_expand.sql',
    'afd10c58428280ba20932a84e1bf394b189df1f2af83bf7d277d0bc7429dd5cb'
  ],
  [
    '0034_ops_error_daily_dependencies',
    '0034_ops_error_daily_dependencies.sql',
    '7a992b5c8489524c0a2b1811beddab0e2a2444e8de751fd6c1358705e0bddab0'
  ],
  [
    '0035_ops_alert_sender',
    '0035_ops_alert_sender.sql',
    '69b8e5513de8669e01eaef934cc11ec8b7b45978ac5125b3377f04abb42c9cda'
  ],
  [
    '0036_ops_privileged_outbox',
    '0036_ops_privileged_outbox.sql',
    'f7381706975b108a7e239ec7e9315225a51b000a72d5cb1e6e0d25735d276d0e'
  ],
  [
    '0037_ops_platform_totp',
    '0037_ops_platform_totp.sql',
    '6c8822a64ed461399b7832768fa7b77eb5f66dc2344b59f4cc9075416b7940d7'
  ],
  [
    '0038_ops_platform_grants',
    '0038_ops_platform_grants.sql',
    '2bd7617d8ed11f23455327f92ecde4c50de87b8777ff2057e319376084504530'
  ],
  [
    '0040_ingest_provenance',
    '0040_ingest_provenance.sql',
    '4003f212be8aacf4309a821300d431c85c1d40981c780236050ad5ff6c3873be'
  ],
  [
    '0041_ops_privileged_audit_retention',
    '0041_ops_privileged_audit_retention.sql',
    'ec95e13fbd9c20e4f67886c4890a613506fe06697187bb07681a8d8f0f27293f'
  ]
] as const;

describe('Ops migration manifest', () => {
  it('keeps 0022 pinned and registers the additive database PII grant binding migration', () => {
    expect(opsMigrationTrustRoot.find(({ id }) => id.startsWith('0023_'))?.id).toBe(
      '0023_database_pii_grant_binding'
    );
    expect(opsMigrationTrustRoot.find(({ id }) => id === '0022_database_pii_reveal')).toEqual({
      id: '0022_database_pii_reveal',
      fileName: '0022_database_pii_reveal.sql',
      checksum: '17dc3ce27e9084e767ab4abddb0baf8660ed2331451207978be85db8ab49563b'
    });
    expect(opsMigrationManifest.map(({ id }) => id)).toContain('0023_database_pii_grant_binding');
  });

  it('adds durable pending versus audited database PII grant state in 0023', () => {
    const lifecycleMigration = opsMigrationManifest.find(
      ({ id }) => id === '0023_database_pii_grant_binding'
    );
    expect(lifecycleMigration?.sql).toContain('audit_completed_at');
    expect(lifecycleMigration?.sql).toContain('audit_completed_at IS NOT NULL');
  });

  it('registers R08-T1 with a daily partition key in the dedup primary key', () => {
    expect(opsMigrationTrustRoot.find(({ id }) => id.startsWith('0024_'))?.id).toBe(
      '0024_realtime_browser_metrics'
    );
    const metricsMigration = opsMigrationManifest.find(
      ({ id }) => id === '0024_realtime_browser_metrics'
    );
    expect(metricsMigration?.sql).toContain('PARTITION BY RANGE (bucket_date)');
    expect(metricsMigration?.sql).toMatch(
      /PRIMARY KEY \(bucket_date, ingest_client_id, idempotency_key\)/u
    );
    expect(metricsMigration?.sql).toContain('ensure_realtime_metric_dedup_partitions');
  });

  it('pins the forward R08 partition fix with a transaction-scoped advisory lock', () => {
    const partitionLockMigration = opsMigrationManifest.find(
      ({ id }) => id === '0025_realtime_metric_dedup_partition_lock'
    );

    expect(opsMigrationTrustRoot.find(({ id }) => id.startsWith('0025_'))?.id).toBe(
      '0025_realtime_metric_dedup_partition_lock'
    );
    expect(partitionLockMigration?.sql).toMatch(/pg_advisory_xact_lock\(\s*hashtextextended\(/u);
    expect(partitionLockMigration?.sql).toContain(
      'ops:realtime_metric_ingest_dedup:partition-ensure'
    );
    expect(partitionLockMigration?.sql).not.toMatch(/\bDROP\s+(?:TABLE|FUNCTION)\b/iu);
  });

  it('registers the OM-21, OM-25B, OM-27, OM-28 and OM-37 migrations after 0029', () => {
    expect(opsMigrationTrustRoot.slice(-11).map(({ id }) => id)).toEqual([
      '0030_ops_log_store',
      '0031_ops_log_quota',
      '0032_ops_schema_admission',
      '0033_ops_error_daily_expand',
      '0034_ops_error_daily_dependencies',
      '0035_ops_alert_sender',
      '0036_ops_privileged_outbox',
      '0037_ops_platform_totp',
      '0038_ops_platform_grants',
      '0040_ingest_provenance',
      '0041_ops_privileged_audit_retention'
    ]);
    const sqlOf = (id: string) =>
      opsMigrationManifest.find((migration) => migration.id === id)!.sql;
    const store = sqlOf('0030_ops_log_store');
    expect(store).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    expect(store).toMatch(
      /CREATE TABLE IF NOT EXISTS log_events[\s\S]*PARTITION BY RANGE \(first_indexed_at\)/u
    );
    expect(store).toContain('gin_trgm_ops');
    expect(store).toContain('CREATE TABLE IF NOT EXISTS log_gaps');
    expect(store).toContain('CREATE TABLE IF NOT EXISTS logagent_cursors');
    expect(store).not.toMatch(/\bDROP\s+(?:TABLE|COLUMN)\b/iu);
    expect(sqlOf('0031_ops_log_quota')).toContain(
      'CREATE TABLE IF NOT EXISTS log_quota_reservations'
    );
    expect(sqlOf('0032_ops_schema_admission')).toContain(
      'CREATE TABLE IF NOT EXISTS ops_schema_generation'
    );
    expect(sqlOf('0033_ops_error_daily_expand')).toContain(
      'CREATE TABLE IF NOT EXISTS ingest_envelopes_v2'
    );
    const dependencies = sqlOf('0034_ops_error_daily_dependencies');
    expect(dependencies).toContain('CREATE TABLE IF NOT EXISTS ops_error_backfill_checkpoint');
    const links = dependencies;
    expect(links).toContain('CREATE TABLE IF NOT EXISTS log_issue_links');
    expect(links).toContain('REFERENCES error_issues(id)');
    const linksStart = links.indexOf('CREATE TABLE IF NOT EXISTS log_issue_links');
    const retentionStart = links.indexOf('ALTER TABLE error_issues', linksStart);
    expect(linksStart).toBeGreaterThanOrEqual(0);
    expect(retentionStart).toBeGreaterThan(linksStart);
    const linksCode = links.slice(linksStart, retentionStart).replace(/--.*$/gmu, '');
    expect(linksCode).not.toMatch(/\bDROP\b|\bTRIGGER\b/iu);
    expect(linksCode).not.toMatch(/\bmessage\b/iu); // the relation row never stores log text
  });

  it('adds separate item-outcome and per-request minute counters in OM-51 0040', () => {
    const provenance = opsMigrationManifest.find(({ id }) => id === '0040_ingest_provenance')?.sql;
    expect(provenance).toMatch(
      /CREATE TABLE ingest_provenance_minute[\s\S]*PRIMARY KEY \(bucket, route, ingress, producer, outcome\)/u
    );
    expect(provenance).toContain("outcome IN ('accepted', 'duplicate', 'rejected_4xx', 'failed_5xx')");
    expect(provenance).toMatch(
      /CREATE TABLE ingest_request_minute[\s\S]*PRIMARY KEY \(bucket, route, ingress, http_status_class\)/u
    );
    expect(provenance).toContain("http_status_class IN ('2xx', '4xx', '5xx')");
    expect(provenance).not.toMatch(/\bDROP\s+(?:TABLE|COLUMN)\b/iu);
  });

  it('registers the additive privileged ledger before the 0037-0038 Platform factor and grant state', () => {
    const privileged = opsMigrationManifest.find(
      ({ id }) => id === '0036_ops_privileged_outbox'
    )!.sql;
    const totp = opsMigrationManifest.find(({ id }) => id === '0037_ops_platform_totp')!.sql;
    const grants = opsMigrationManifest.find(({ id }) => id === '0038_ops_platform_grants')!.sql;
    expect(privileged).toContain('CREATE TABLE IF NOT EXISTS ops_privileged_operations');
    expect(privileged).toContain('CREATE TABLE IF NOT EXISTS ops_privileged_audit_entries');
    expect(privileged).toContain('CREATE TABLE IF NOT EXISTS ops_privileged_outbox');
    expect(privileged).toContain('privileged_event_id');
    expect(privileged).toContain('alert_deliveries_privileged_source_check');
    expect(totp).toContain('ops_platform_totp_factors');
    expect(totp).toContain('ops_totp_timestep_use');
    expect(totp).toContain('ops_platform_totp_rotate_requests');
    expect(totp).toContain("status IN ('pending', 'consumed', 'expired')");
    const rotateRequests = totp.slice(
      totp.indexOf('CREATE TABLE IF NOT EXISTS ops_platform_totp_rotate_requests'),
      totp.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS ops_platform_totp_one_pending_rotate_per_uid')
    );
    expect(rotateRequests).not.toMatch(/\b(?:encrypted_secret|otpauth_uri)\b/iu);
    expect(totp).toContain('PRIMARY KEY (factor_id, factor_generation, time_step)');
    expect(grants).toContain('ops_platform_grants');
    expect(grants).toContain('ops_totp_rate_limits');
    expect(grants).not.toMatch(/\bDROP\s+(?:TABLE|COLUMN)\b/iu);
    expect(opsMigrationTrustRoot.some(({ id }) => id.startsWith('0036_'))).toBe(true);
  });

  it('adds transition attribution, durable sender leases, and a post-cutover alert watermark in 0035', () => {
    const sender = opsMigrationManifest.find(
      (migration) => migration.id === '0035_ops_alert_sender'
    );
    expect(sender?.sql).toContain('transition_id');
    expect(sender?.sql).toContain('link_generation');
    expect(sender?.sql).toContain('principal_ns');
    expect(sender?.sql).toContain('principal_id');
    expect(sender?.sql).toContain('link_generation');
    expect(sender?.sql).toContain('CREATE TABLE IF NOT EXISTS alert_dispatch_transitions');
    expect(sender?.sql).not.toContain('recipient_ref');
    expect(sender?.sql).toContain("metadata ?| ARRAY['recipientReference', 'recipientCiphertext']");
    expect(sender?.sql).toContain('CREATE TABLE IF NOT EXISTS alert_sender_lease');
    expect(sender?.sql).toContain('CREATE TABLE IF NOT EXISTS alert_sender_watermark');
    expect(sender?.sql).toContain("'PRE_CUTOVER_UNVERIFIED'");
  });

  it('folds bounded OM-27E retention into the planned 0034 migration without allocating a duplicate id', () => {
    const retention = opsMigrationManifest.find(
      (migration) => migration.id === '0034_ops_error_daily_dependencies'
    );
    expect(retention?.sql).toContain('CREATE OR REPLACE FUNCTION run_daily_error_retention');
    expect(retention?.sql).toContain("RAISE EXCEPTION 'OPS_RETENTION_ROLE_REQUIRED'");
    expect(retention?.sql).toContain("RAISE EXCEPTION 'OPS_RETENTION_ROLE_UNSAFE'");
    expect(retention?.sql).toContain('LIMIT 1000');
    expect(retention?.sql).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('attests every canonical SQL byte sequence against the pinned trust root', () => {
    expect(opsMigrationTrustRoot).toEqual(
      expectedTrustRoot.map(([id, fileName, checksum]) => ({ id, fileName, checksum }))
    );
    expect(opsMigrationManifest.map((migration) => migration.checksum)).toEqual(
      opsMigrationManifest.map((migration) =>
        createHash('sha256').update(migration.sql, 'utf8').digest('hex')
      )
    );
  });

  it('rejects a non-0001 fixture byte mutation instead of blessing a new digest', () => {
    const fixtureDirectory = mkdtempSync(join(tmpdir(), 'ops-migration-manifest-'));
    for (const [, fileName] of expectedTrustRoot) {
      copyFileSync(
        new URL(`../migrations/${fileName}`, import.meta.url),
        join(fixtureDirectory, fileName)
      );
    }
    writeFileSync(join(fixtureDirectory, '0002_error_operations.sql'), 'tampered\n');

    expect(() => loadOpsMigrationManifest(fixtureDirectory)).toThrow(
      'OPS_MIGRATION_CHECKSUM_MISMATCH:0002_error_operations'
    );
  });

  it('rejects a migration directory whose filenames differ from the trust root', () => {
    const fixtureDirectory = mkdtempSync(join(tmpdir(), 'ops-migration-manifest-'));
    mkdirSync(fixtureDirectory, { recursive: true });
    for (const [, fileName] of expectedTrustRoot) {
      copyFileSync(
        new URL(`../migrations/${fileName}`, import.meta.url),
        join(fixtureDirectory, fileName)
      );
    }
    writeFileSync(join(fixtureDirectory, '0014_unregistered.sql'), 'SELECT 1;\n');

    expect(() => loadOpsMigrationManifest(fixtureDirectory)).toThrow(
      'OPS_MIGRATION_DIRECTORY_MISMATCH'
    );
  });
});
