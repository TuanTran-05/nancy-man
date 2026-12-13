import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      'apps/web/e2e/**/*.spec.ts',
      'apps/sql-worker/src/security/databaseExplorerPostgres.integration.test.ts',
      'apps/api/src/modules/database/databaseExplorerPostgres.integration.test.ts',
      'apps/api/src/modules/audit/privilegedOperationsPostgres.integration.test.ts',
      'apps/api/src/modules/logs/logBatchPostgres.integration.test.ts',
      'apps/processor/src/issues/postgresIssueRepository.postgres.test.ts',
      'apps/processor/src/issues/postgresLogIssueLinks.postgres.test.ts',
      'apps/notifier/src/outbox/dispatchPending.postgres.test.ts',
      'apps/api/src/modules/issues/postgresIssueInbox.postgres.test.ts',
      'packages/db/src/opsLogStoreMigration.postgres.test.ts',
      'packages/db/src/opsSchemaAdmissionPostgres.integration.test.ts',
      'apps/processor/src/jobs/errorBackfillPostgres.integration.test.ts',
      'apps/processor/src/jobs/errorCutoverParityPostgres.integration.test.ts',
      'apps/processor/src/jobs/errorSchemaCutoverPostgres.integration.test.ts',
      'apps/api/src/modules/logs/logQueryCoverage.postgres.integration.test.ts',
      'apps/processor/src/jobs/dailyErrorRetention.postgres.test.ts',
      '.worktrees/**'
    ],
    setupFiles: ['apps/web/src/web/test-setup.ts']
  }
});
