import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type OpsMigration = {
  id: string;
  sql: string;
  checksum: string;
};

type MigrationTrustRootEntry = {
  id: string;
  fileName: string;
  checksum: string;
};

export const opsMigrationTrustRoot: readonly MigrationTrustRootEntry[] = [
  {
    id: '0001_ops_foundation',
    fileName: '0001_ops_foundation.sql',
    checksum: '0e303858d2091d0f1375d2ee211062091919b8365b8e1a075173b959a780e942'
  },
  {
    id: '0002_error_operations',
    fileName: '0002_error_operations.sql',
    checksum: '1df63ed69d64e3b3449dcb1c404ffd6abae18d92a1178759aa73772c410a1619'
  },
  {
    id: '0003_ingest_processing_state',
    fileName: '0003_ingest_processing_state.sql',
    checksum: '10292c2e3be2d30395cfc76ff0cd55828e8d8d3b0074519f9ef9a1786d3cecb3'
  },
  {
    id: '0004_error_source_extensions',
    fileName: '0004_error_source_extensions.sql',
    checksum: '676198a75e43996ea2010b60368828bd533e46adb253cc4ad0dfa3b51f94ad40'
  },
  {
    id: '0005_error_issue_affected_users',
    fileName: '0005_error_issue_affected_users.sql',
    checksum: '3ab43ebc57fe064f6bd2c7c289bf16304ff9a5ac2485e1fc563902738c7c892a'
  },
  {
    id: '0006_release_publishers',
    fileName: '0006_release_publishers.sql',
    checksum: '66905b9dea2aefdac765ed45b09c8aae65919079f0dd194556e867f5cf23bcc6'
  },
  {
    id: '0007_ingest_nonces',
    fileName: '0007_ingest_nonces.sql',
    checksum: 'cf7ffd2a09ff6d72a084979eeef76173617a64a0628132be837b3a004702c829'
  },
  {
    id: '0008_ingest_rate_limits',
    fileName: '0008_ingest_rate_limits.sql',
    checksum: '91474dde1a011d14ed1ced29afa1c0a9187ae3b3182866f0589c41fbace9b346'
  },
  {
    id: '0009_alert_delivery_outbox',
    fileName: '0009_alert_delivery_outbox.sql',
    checksum: '5e517e7c2a1da9a930182d9715055c3e28fde0b0e0d485cb3c0f00ff2a1eebc8'
  },
  {
    id: '0010_ops_login_challenges',
    fileName: '0010_ops_login_challenges.sql',
    checksum: 'f200e35a60f5d885232df568e1a0ff29b018ae85bb41c57c00ea01bdd9326891'
  },
  {
    id: '0011_ops_mfa_enrollment_tokens',
    fileName: '0011_ops_mfa_enrollment_tokens.sql',
    checksum: '2de81af62f5aff331aab88456f6b19eee4d4fe66ef052ea20cfa7d27872a9629'
  },
  {
    id: '0012_sql_execution_audit',
    fileName: '0012_sql_execution_audit.sql',
    checksum: 'aaa2a9a6e4d7776ccb8099a78d687af748288a29680b79c4c97184ccf70f1f1d'
  },
  {
    id: '0013_sql_session_elevations',
    fileName: '0013_sql_session_elevations.sql',
    checksum: 'ad11197d1d48df1e4df5f7cc719fc57cc7e3827d60fd799ff282b242cfba7a5a'
  },
  {
    id: '0014_ops_account_administration',
    fileName: '0014_ops_account_administration.sql',
    checksum: '3ca78b98b51979767355df5d148222c28b6e9ba3fa75aeb7ead2574c87617cca'
  },
  {
    id: '0015_ops_secret_elevations',
    fileName: '0015_ops_secret_elevations.sql',
    checksum: 'e6619cd336f43265cce3dca9b846fae2f03e5700f8f50581afe2eb68862dc020'
  },
  {
    id: '0016_ops_secret_elevation_reuse',
    fileName: '0016_ops_secret_elevation_reuse.sql',
    checksum: '992c741ba83a9fa03028c475494c5c1b4e514ed945c939dcb8d94d1bf3bce98c'
  },
  {
    id: '0017_ops_config_changes',
    fileName: '0017_ops_config_changes.sql',
    checksum: '494a2d02909e3c6b7bdf401d585f36057285e2ebaf4843893ef8faf0d270bcd9'
  },
  {
    id: '0018_ops_config_application_blocks_partial_unique',
    fileName: '0018_ops_config_application_blocks_partial_unique.sql',
    checksum: '848472343435a458ac9e1b65472a5bcc6c9944703a55536f8eeb327bb3781f91'
  },
  {
    id: '0019_ops_runtime_telemetry_ingest_client',
    fileName: '0019_ops_runtime_telemetry_ingest_client.sql',
    checksum: 'f7e025047a96df667c02ec7ee111d52139a7233089dfa94630f6701ad5910fbe'
  },
  {
    id: '0020_ingest_processing_completed_at',
    fileName: '0020_ingest_processing_completed_at.sql',
    checksum: 'd329c6564c436bf6d14bfcba2b3e61de23ac340eaf6c6d281d47334853b206ac'
  },
  {
    id: '0021_telemetry_source_clients',
    fileName: '0021_telemetry_source_clients.sql',
    checksum: 'df9008b87cbaad7026ec7633cecbdb2f5f9f60f4fa6403631edc47c57c01d3d3'
  },
  {
    id: '0022_database_pii_reveal',
    fileName: '0022_database_pii_reveal.sql',
    checksum: '17dc3ce27e9084e767ab4abddb0baf8660ed2331451207978be85db8ab49563b'
  },
  {
    id: '0023_database_pii_grant_binding',
    fileName: '0023_database_pii_grant_binding.sql',
    checksum: '2e9fe30ee37ae1fc358b9b8700c3968226ccd69e265ce3a3e67820478771efb6'
  },
  {
    id: '0024_realtime_browser_metrics',
    fileName: '0024_realtime_browser_metrics.sql',
    checksum: '866ba5c72b375d387b7723cc44bffe4e4c03f3c1b6a5a7cd22feec1e8de66407'
  },
  {
    id: '0025_realtime_metric_dedup_partition_lock',
    fileName: '0025_realtime_metric_dedup_partition_lock.sql',
    checksum: '1080b132c411bb3316eef622909fd8ef3ed19cb6790d417ac2eeac39c2ebdf5d'
  },
  {
    id: '0026_platform_identity_foundation',
    fileName: '0026_platform_identity_foundation.sql',
    checksum: 'c7c05bddd30d1810bef90ca477f91eaa1528a7ca7bee70e6d4670fd15aa0dde6'
  },
  {
    id: '0027_dual_principal_actors',
    fileName: '0027_dual_principal_actors.sql',
    checksum: 'e06fae9740d298982b234f1e685184bd7fa8ff47a4ef1e9fad617d2efa36a666'
  },
  {
    id: '0028_audit_ledger_v2',
    fileName: '0028_audit_ledger_v2.sql',
    checksum: '927ccc92edab51937883da08dee841479ad4bbeb2ba4ceb8868f8ddc99d09544'
  },
  {
    id: '0029_privileged_reservations',
    fileName: '0029_privileged_reservations.sql',
    checksum: '7193990343ee231e4cfe6b0a2d1dbae47c4ad8fd5b90ee1cbd13ffa22beec8b1'
  },
  {
    id: '0030_ops_log_store',
    fileName: '0030_ops_log_store.sql',
    checksum: 'da9185106e6acb755432272a41d4bce8b89dfa7f31988e07ae644aeb7d232c4b'
  },
  {
    id: '0031_ops_log_quota',
    fileName: '0031_ops_log_quota.sql',
    checksum: 'f165262d2cc886f717d4e415c41ba2d1856ba371e00bb858764901731d4ec351'
  },
  {
    id: '0032_ops_schema_admission',
    fileName: '0032_ops_schema_admission.sql',
    checksum: 'ca792ea66f887395c03be0901e391a0f8ed782f7f538788db140507bb8fbe711'
  },
  {
    id: '0033_ops_error_daily_expand',
    fileName: '0033_ops_error_daily_expand.sql',
    checksum: 'afd10c58428280ba20932a84e1bf394b189df1f2af83bf7d277d0bc7429dd5cb'
  },
  {
    id: '0034_ops_error_daily_dependencies',
    fileName: '0034_ops_error_daily_dependencies.sql',
    checksum: '7a992b5c8489524c0a2b1811beddab0e2a2444e8de751fd6c1358705e0bddab0'
  },
  {
    id: '0035_ops_alert_sender',
    fileName: '0035_ops_alert_sender.sql',
    checksum: '69b8e5513de8669e01eaef934cc11ec8b7b45978ac5125b3377f04abb42c9cda'
  },
  {
    id: '0036_ops_privileged_outbox',
    fileName: '0036_ops_privileged_outbox.sql',
    checksum: 'f7381706975b108a7e239ec7e9315225a51b000a72d5cb1e6e0d25735d276d0e'
  },
  {
    id: '0037_ops_platform_totp',
    fileName: '0037_ops_platform_totp.sql',
    checksum: '6c8822a64ed461399b7832768fa7b77eb5f66dc2344b59f4cc9075416b7940d7'
  },
  {
    id: '0038_ops_platform_grants',
    fileName: '0038_ops_platform_grants.sql',
    checksum: '2bd7617d8ed11f23455327f92ecde4c50de87b8777ff2057e319376084504530'
  },
  {
    id: '0040_ingest_provenance',
    fileName: '0040_ingest_provenance.sql',
    checksum: '4003f212be8aacf4309a821300d431c85c1d40981c780236050ad5ff6c3873be'
  },
  {
    id: '0041_ops_privileged_audit_retention',
    fileName: '0041_ops_privileged_audit_retention.sql',
    checksum: 'ec95e13fbd9c20e4f67886c4890a613506fe06697187bb07681a8d8f0f27293f'
  }
];

export function loadOpsMigrationManifest(migrationDirectory: string): readonly OpsMigration[] {
  const expectedFileNames = opsMigrationTrustRoot.map((migration) => migration.fileName);
  const actualFileNames = readdirSync(migrationDirectory).sort();
  if (actualFileNames.length !== expectedFileNames.length) {
    throw new Error('OPS_MIGRATION_DIRECTORY_MISMATCH');
  }
  for (const [index, fileName] of expectedFileNames.entries()) {
    if (actualFileNames[index] !== fileName) {
      throw new Error('OPS_MIGRATION_DIRECTORY_MISMATCH');
    }
  }

  return opsMigrationTrustRoot.map((migration) => {
    const sqlBytes = readFileSync(join(migrationDirectory, migration.fileName));
    const checksum = createHash('sha256').update(sqlBytes).digest('hex');
    if (checksum !== migration.checksum) {
      throw new Error(`OPS_MIGRATION_CHECKSUM_MISMATCH:${migration.id}`);
    }
    return { id: migration.id, sql: sqlBytes.toString('utf8'), checksum };
  });
}

export const opsMigrationManifest = loadOpsMigrationManifest(
  fileURLToPath(new URL('../migrations/', import.meta.url))
);
