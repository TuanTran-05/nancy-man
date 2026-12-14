import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'apps/sql-worker/src/security/databaseExplorerPostgres.integration.test.ts',
      'apps/api/src/modules/database/databaseAudit.integration.test.ts',
      'apps/api/src/modules/database/databaseExplorerPostgres.integration.test.ts',
      'apps/api/src/modules/audit/privilegedOperationsPostgres.integration.test.ts',
      'apps/api/src/modules/logs/logBatchPostgres.integration.test.ts',
      'apps/processor/src/issues/postgresIssueRepository.postgres.test.ts',
      'apps/processor/src/issues/postgresLogIssueLinks.postgres.test.ts',
      'apps/notifier/src/outbox/dispatchPending.postgres.test.ts',
      'packages/db/src/opsLogStoreMigration.postgres.test.ts',
      'apps/api/src/modules/issues/postgresIssueInbox.postgres.test.ts',
      'packages/db/src/opsSchemaAdmissionPostgres.integration.test.ts',
      'apps/processor/src/jobs/errorBackfillPostgres.integration.test.ts',
      'apps/processor/src/jobs/dailyErrorRetention.postgres.test.ts',
      'apps/processor/src/jobs/errorCutoverParityPostgres.integration.test.ts',
      'apps/processor/src/jobs/errorSchemaCutoverPostgres.integration.test.ts',
      'apps/api/src/modules/logs/logQueryCoverage.postgres.integration.test.ts',
      'apps/api/src/modules/ingest/ingestProvenancePostgres.integration.test.ts'
    ],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
});
