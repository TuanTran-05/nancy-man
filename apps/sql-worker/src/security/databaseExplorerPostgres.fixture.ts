import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { DATABASE_POLICY_VERSION } from '../../../../packages/security/src/database/columnPolicy.js';
import type {
  DatabaseExplorerSchemaSnapshot,
  DatabaseTargetId
} from '../../../../packages/contracts/src/databaseExplorer.js';
import type { SqlWorkerActor } from '../../../../packages/contracts/src/workerProtocol.js';
import { renderDatabaseExplorerGrants } from '../../../../deploy/postgres/render-database-explorer-grants.js';
import { createExplorerSchemaReader } from '../explorer/schemaReader.js';
import { readProductionSchema } from '../schema/introspectSchema.js';
import type { AvailableTargetEntry } from '../database/targetRegistry.js';
import { SqlWorkerClient } from '../../../api/src/modules/sql/workerClient.js';
import { startOpsSqlWorker } from '../runtime/main.js';

type IntegrationTargetId = 'edutrack_production' | 'ops';

export type PostgresIntegrationTarget = {
  targetId: DatabaseTargetId;
  login: string;
  capabilityRole: string;
  databaseName: string;
  marker: string;
  host: '127.0.0.1';
  port: 56471;
  browserUrl: string;
  adminUrl: string;
  staleAdminRole: string;
  staleDependentRole: string;
  unexpectedLoginGroup: string;
};

export type PostgresIntegrationConfig = {
  runtime: 'shared-test-cluster';
  tempRoot: string;
  runSuffix: string;
  controlUrl: string;
  hmacSecret: string;
  cursorKey: string;
  schemaOwnerRole: string;
  creatorRole: string;
  fixtureSchema: string;
  fixtureRelation: string;
  safeColumn: string;
  blockedColumn: string;
  targets: Record<IntegrationTargetId, PostgresIntegrationTarget>;
};

export const integrationActor: SqlWorkerActor = {
  userId: 'postgres-integration-owner',
  sessionId: 'postgres-integration-session',
  role: 'ops_maintainer'
};

export type PostgresWorkerFixture = {
  config: PostgresIntegrationConfig;
  client: SqlWorkerClient;
  adminPools: Record<IntegrationTargetId, Pool>;
  browserPools: Record<IntegrationTargetId, Pool>;
  snapshots: Record<IntegrationTargetId, DatabaseExplorerSchemaSnapshot>;
  socketPath: string;
  setTargetAvailable: (targetId: IntegrationTargetId, available: boolean) => Promise<void>;
  close: () => Promise<void>;
};

function createIntegrationPool(connectionString: string, max: number): Pool {
  // The shared 56471 test cluster has SSL disabled. Keep verify-full in the
  // worker URL so its production URL guard still runs, then explicitly disable
  // transport SSL on this isolated loopback-only fixture pool.
  const testUrl = new URL(connectionString);
  for (const parameter of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey']) {
    testUrl.searchParams.delete(parameter);
  }
  const pool = new Pool({ connectionString: testUrl.toString(), max, ssl: false });
  pool.on('error', () => undefined);
  return pool;
}

function isTargetId(value: string): value is DatabaseTargetId {
  return value === 'edutrack_production' || value === 'ops';
}

function quoteIdentifier(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(value)) {
    throw new Error('PostgreSQL integration identifier is invalid');
  }
  return `"${value}"`;
}

function renderIntegrationGrants(
  snapshot: DatabaseExplorerSchemaSnapshot,
  capabilityRole: string
): string {
  const canonical = '"ops_database_browser"';
  const sql = renderDatabaseExplorerGrants({ snapshot });
  if (!sql.includes(canonical)) {
    throw new Error('Database Explorer grants did not include the expected capability role');
  }
  return sql.replaceAll(canonical, quoteIdentifier(capabilityRole));
}

function assertConnectionUrl(
  serialized: string,
  input: { database: string; user: string; sslmode: string }
): void {
  const url = new URL(serialized);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '56471' ||
    url.pathname !== `/${input.database}` ||
    decodeURIComponent(url.username) !== input.user ||
    url.searchParams.get('sslmode') !== input.sslmode
  ) {
    throw new Error('PostgreSQL integration connection must stay on 127.0.0.1:56471');
  }
}

export async function readPostgresIntegrationConfig(): Promise<PostgresIntegrationConfig> {
  const configPath = process.env.DATABASE_EXPLORER_TEST_CONFIG;
  if (!configPath)
    throw new Error(
      'DATABASE_EXPLORER_TEST_CONFIG is required; run the PostgreSQL integration gate'
    );
  const details = await stat(configPath);
  if (!details.isFile() || (details.mode & 0o777) !== 0o600) {
    throw new Error('PostgreSQL integration config must be a regular mode-0600 file');
  }
  const parsed: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PostgreSQL integration config is malformed');
  }
  const config = parsed as PostgresIntegrationConfig;
  if (
    config.runtime !== 'shared-test-cluster' ||
    !/^[a-f0-9]{12}$/u.test(config.runSuffix) ||
    !config.tempRoot ||
    !config.hmacSecret ||
    !config.cursorKey ||
    !config.targets?.edutrack_production ||
    !config.targets?.ops
  ) {
    throw new Error('PostgreSQL integration config is incomplete');
  }
  assertConnectionUrl(config.controlUrl, {
    database: 'postgres',
    user: 'deploy',
    sslmode: 'disable'
  });
  if (
    config.schemaOwnerRole !== `orch_om34_${config.runSuffix}_schema_owner` ||
    config.creatorRole !== `orch_om34_${config.runSuffix}_creator`
  ) {
    throw new Error('PostgreSQL integration fixture roles must be disposable orch_om34 roles');
  }

  for (const targetId of ['edutrack_production', 'ops'] as const) {
    const target = config.targets[targetId];
    const targetSuffix = targetId === 'edutrack_production' ? 'platform' : 'ops';
    const prefix = `orch_om34_${config.runSuffix}_${targetSuffix}`;
    if (
      target.targetId !== targetId ||
      !isTargetId(target.targetId) ||
      target.databaseName !== prefix ||
      target.login !== `${prefix}_login` ||
      target.capabilityRole !== `${prefix}_browser` ||
      target.staleAdminRole !== `${prefix}_stale_admin` ||
      target.staleDependentRole !== `${prefix}_stale_dependent` ||
      target.unexpectedLoginGroup !== `${prefix}_login_group` ||
      target.host !== '127.0.0.1' ||
      target.port !== 56471
    ) {
      throw new Error(`PostgreSQL integration target config is invalid: ${targetId}`);
    }
    assertConnectionUrl(target.browserUrl, {
      database: target.databaseName,
      user: target.login,
      sslmode: 'verify-full'
    });
    assertConnectionUrl(target.adminUrl, {
      database: target.databaseName,
      user: 'deploy',
      sslmode: 'disable'
    });
  }
  return config;
}

async function provisionIntegrationRolePolicy(
  config: PostgresIntegrationConfig,
  target: PostgresIntegrationTarget,
  admin: Pool,
  grantsSql: string
): Promise<void> {
  const database = quoteIdentifier(target.databaseName);
  const login = quoteIdentifier(target.login);
  const capability = quoteIdentifier(target.capabilityRole);
  const schemaOwner = quoteIdentifier(config.schemaOwnerRole);
  const creator = quoteIdentifier(config.creatorRole);
  const staleAdmin = quoteIdentifier(target.staleAdminRole);
  const staleDependent = quoteIdentifier(target.staleDependentRole);
  const unexpectedLoginGroup = quoteIdentifier(target.unexpectedLoginGroup);
  const password = new URL(target.browserUrl).password;
  if (!/^[a-f0-9]{48}$/u.test(password)) {
    throw new Error('PostgreSQL integration browser credential is invalid');
  }

  await admin.query(`
    BEGIN;
    ALTER ROLE ${capability} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION NOBYPASSRLS;
    ALTER ROLE ${login} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
      INHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD '${password}';
    REVOKE ${capability} FROM ${staleAdmin} CASCADE;
    REVOKE ${staleAdmin} FROM ${staleDependent} CASCADE;
    REVOKE pg_read_all_data FROM ${login} CASCADE;
    REVOKE ${unexpectedLoginGroup} FROM ${login} CASCADE;
    REVOKE ${capability} FROM ${login} CASCADE;
    GRANT ${capability} TO ${login} WITH INHERIT TRUE, SET FALSE;
    REVOKE ALL PRIVILEGES ON DATABASE ${database} FROM ${capability};
    REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC;
    GRANT CONNECT ON DATABASE ${database} TO ${capability};
    REVOKE ALL PRIVILEGES ON DATABASE ${database} FROM ${login};
    ALTER ROLE ${login} SET default_transaction_read_only = 'on';
    ALTER ROLE ${login} SET statement_timeout = '15s';
    ALTER ROLE ${login} SET lock_timeout = '2s';
    ALTER ROLE ${login} SET idle_in_transaction_session_timeout = '30s';
    ALTER ROLE ${login} SET search_path = 'pg_catalog';
    REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC;
    REVOKE CREATE ON SCHEMA public FROM ${creator} CASCADE;
    REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${capability};
    REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${login};
    REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${capability};
    REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${login};
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM ${capability};
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM ${login};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE ALL ON TABLES FROM PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE ALL ON TABLES FROM ${capability};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE ALL ON TABLES FROM ${login};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE ALL ON SEQUENCES FROM PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE ALL ON SEQUENCES FROM ${capability};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE ALL ON SEQUENCES FROM ${login};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE EXECUTE ON FUNCTIONS FROM ${capability};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner}
      REVOKE EXECUTE ON FUNCTIONS FROM ${login};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public
      REVOKE ALL ON TABLES FROM ${capability};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public
      REVOKE ALL ON SEQUENCES FROM ${capability};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public
      REVOKE EXECUTE ON FUNCTIONS FROM ${capability};
    GRANT USAGE ON SCHEMA public TO ${capability};
    COMMIT;
  `);
  await admin.query(grantsSql);
}

async function dropFixtureResources(
  config: PostgresIntegrationConfig,
  controlPool: Pool
): Promise<void> {
  const targets = Object.values(config.targets);
  const failures: unknown[] = [];
  for (const target of targets) {
    try {
      await controlPool.query(
        `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [target.databaseName]
      );
      await controlPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(target.databaseName)}`);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const target of targets) {
    const revokeStatements = [
      `REVOKE ${quoteIdentifier(target.capabilityRole)} FROM ${quoteIdentifier(target.login)} CASCADE`,
      `REVOKE ${quoteIdentifier(target.capabilityRole)} FROM ${quoteIdentifier(target.staleAdminRole)} CASCADE`,
      `REVOKE ${quoteIdentifier(target.staleAdminRole)} FROM ${quoteIdentifier(target.staleDependentRole)} CASCADE`,
      `REVOKE pg_read_all_data FROM ${quoteIdentifier(target.login)} CASCADE`,
      `REVOKE ${quoteIdentifier(target.unexpectedLoginGroup)} FROM ${quoteIdentifier(target.login)} CASCADE`
    ];
    for (const sql of revokeStatements) {
      try {
        await controlPool.query(sql);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  const roles = targets.flatMap((target) => [
    target.login,
    target.capabilityRole,
    target.staleAdminRole,
    target.staleDependentRole,
    target.unexpectedLoginGroup
  ]);
  roles.push(config.creatorRole, config.schemaOwnerRole);
  for (const role of roles) {
    try {
      await controlPool.query(`DROP ROLE IF EXISTS ${quoteIdentifier(role)}`);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'PostgreSQL fixture cleanup failed');
}

export async function startPostgresWorkerFixture(): Promise<PostgresWorkerFixture> {
  const config = await readPostgresIntegrationConfig();
  const controlPool = createIntegrationPool(config.controlUrl, 2);
  const adminPools: Record<IntegrationTargetId, Pool> = {
    edutrack_production: createIntegrationPool(config.targets.edutrack_production.adminUrl, 2),
    ops: createIntegrationPool(config.targets.ops.adminUrl, 2)
  };
  const browserPools: Record<IntegrationTargetId, Pool> = {
    edutrack_production: createIntegrationPool(config.targets.edutrack_production.browserUrl, 2),
    ops: createIntegrationPool(config.targets.ops.browserUrl, 2)
  };
  const snapshots = {} as Record<IntegrationTargetId, DatabaseExplorerSchemaSnapshot>;
  const checksums: Partial<Record<DatabaseTargetId, string>> = {};
  const workerSocket = join(config.tempRoot, `worker-${process.pid}-${randomUUID()}.sock`);
  let worker: Awaited<ReturnType<typeof startOpsSqlWorker>> | undefined;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    const failures: unknown[] = [];
    try {
      await worker?.close();
    } catch (error) {
      failures.push(error);
    }
    const poolResults = await Promise.allSettled([
      ...Object.values(browserPools).map((pool) => pool.end()),
      ...Object.values(adminPools).map((pool) => pool.end())
    ]);
    failures.push(...poolResults.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    ));
    try {
      await dropFixtureResources(config, controlPool);
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await controlPool.end();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'PostgreSQL fixture close failed');
  };

  try {
    for (const targetId of ['edutrack_production', 'ops'] as const) {
      const target = config.targets[targetId];
      const pool = adminPools[targetId];
      const structuralConnection = await pool.connect();
      let structural;
      try {
        structural = await readProductionSchema({ database: structuralConnection });
      } finally {
        structuralConnection.release();
      }
      checksums[targetId] = structural.checksum;

      const availableTarget: AvailableTargetEntry = {
        id: targetId,
        label: targetId === 'ops' ? 'OM-34 Ops fixture' : 'OM-34 Platform fixture',
        status: 'available',
        pool: pool as unknown as AvailableTargetEntry['pool'],
        databaseName: target.databaseName,
        role: target.login
      };
      const approval = {
        version: DATABASE_POLICY_VERSION,
        targets: { [targetId]: structural.checksum }
      };
      const readSnapshot = createExplorerSchemaReader({
        target: availableTarget,
        getPolicyApproval: () => approval
      });
      const snapshot = await readSnapshot();
      snapshots[targetId] = snapshot;
      const grantsSql = renderIntegrationGrants(snapshot, target.capabilityRole);
      await provisionIntegrationRolePolicy(config, target, pool, grantsSql);
    }

    const policyApproval = JSON.stringify({
      version: DATABASE_POLICY_VERSION,
      targets: checksums
    });
    const secretValues: Record<string, string> = {
      'integration-worker-hmac': config.hmacSecret,
      'integration-cursor-key': config.cursorKey,
      'integration-policy-approval': policyApproval,
      'integration-edutrack-database-url': config.targets.edutrack_production.browserUrl,
      'integration-ops-database-url': config.targets.ops.browserUrl
    };
    const environment: NodeJS.ProcessEnv = {
      OPS_SECRET_DIRECTORY: join(config.tempRoot, 'secrets'),
      OPS_SQL_SOCKET_PATH: workerSocket,
      OPS_SQL_WORKER_HMAC_REFERENCE: 'integration-worker-hmac',
      OPS_SQL_READ_ENABLED: 'false',
      OPS_SQL_MUTATION_ENABLED: 'false',
      OPS_DATABASE_EXPLORER_ENABLED: 'true',
      OPS_DATABASE_CURSOR_KEY_REFERENCE: 'integration-cursor-key',
      OPS_DATABASE_POLICY_APPROVAL_REFERENCE: 'integration-policy-approval',
      OPS_DATABASE_EDUTRACK_ENABLED: 'true',
      OPS_DATABASE_EDUTRACK_URL_REFERENCE: 'integration-edutrack-database-url',
      OPS_DATABASE_EDUTRACK_NAME: config.targets.edutrack_production.databaseName,
      OPS_DATABASE_EDUTRACK_ROLE: config.targets.edutrack_production.login,
      OPS_DATABASE_OPS_ENABLED: 'true',
      OPS_DATABASE_OPS_URL_REFERENCE: 'integration-ops-database-url',
      OPS_DATABASE_OPS_NAME: config.targets.ops.databaseName,
      OPS_DATABASE_OPS_ROLE: config.targets.ops.login,
      OPS_TELEMETRY_ENABLED: 'false'
    };
    worker = await startOpsSqlWorker({
      environment,
      resolveSecret: async (reference) => secretValues[reference] ?? null,
      createExplorerPool: (_targetId, databaseUrl) => createIntegrationPool(databaseUrl, 2)
    });
    const client = new SqlWorkerClient({ socketPath: workerSocket, secret: config.hmacSecret });

    return {
      config,
      client,
      adminPools,
      browserPools,
      snapshots,
      socketPath: workerSocket,
      setTargetAvailable: async (targetId, available) => {
        const target = config.targets[targetId];
        const database = quoteIdentifier(target.databaseName);
        await controlPool.query(`ALTER DATABASE ${database} WITH ALLOW_CONNECTIONS ${available}`);
        if (!available) {
          await controlPool.query(
            `SELECT pg_terminate_backend(pid)
             FROM pg_stat_activity
             WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [target.databaseName]
          );
        }
      },
      close
    };
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'database',
      status: 500,
      errorMode: 'code-only'
    });
    try {
      await close();
    } catch (closeError) {
      captureOpsException(closeError, {
        code: 'UNHANDLED_PROMISE_REJECTION',
        source: 'database',
        status: 500,
        errorMode: 'code-only'
      });
    }
    throw error;
  }
}
