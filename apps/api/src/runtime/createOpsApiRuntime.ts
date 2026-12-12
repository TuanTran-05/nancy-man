import { createOpsApi } from '../index.js';
import { createIngestOnlyApi } from '../ingestApp.js';
import type { WriteAdmission } from './freezeGate.js';
import { OpsAuthService } from '../modules/auth/authService.js';
import { PostgresOpsAuthRepository } from '../modules/auth/postgresAuthRepository.js';
import { PostgresSqlElevationRepository } from '../modules/auth/postgresSqlElevationRepository.js';
import { PostgresTotpEnrollmentRepository } from '../modules/auth/postgresTotpEnrollmentRepository.js';
import { PostgresStepUpRepository } from '../modules/auth/postgresStepUpRepository.js';
import { StepUpService } from '../modules/auth/stepUpService.js';
import { SqlElevationService } from '../modules/auth/sqlElevation.js';
import { TotpEnrollmentService } from '../modules/auth/totpEnrollment.js';
import { PostgresIssueInbox } from '../modules/issues/postgresIssueInbox.js';
import { PostgresIssueWorkflow } from '../modules/issues/postgresIssueWorkflow.js';
import { PostgresIncidentStore } from '../modules/incidents/postgresIncidentStore.js';
import { authorizeOpsSession } from '../modules/auth/sessionAuthorization.js';
import { OpsSessionRepository } from '../../../../packages/db/src/repositories/opsSessions.js';
import { createBrowserIngestService } from '../modules/ingest/browserIngest.js';
import { PostgresBrowserRateLimiter } from '../modules/ingest/postgresBrowserRateLimiter.js';
import { PostgresIngestStore } from '../modules/ingest/postgresIngestStore.js';
import { PostgresNonceStore } from '../modules/ingest/postgresNonceStore.js';
import { createServerIngestService } from '../modules/ingest/serverIngest.js';
import { resolveIngestIngress } from '../modules/ingest/ingestProvenance.js';
import { FileObjectStore } from '../modules/releases/fileObjectStore.js';
import {
  PostgresReleasePublisherStore,
  PostgresReleaseRepository
} from '../modules/releases/postgresReleaseStore.js';
import { createReleasePublisherService } from '../modules/releases/releasePublisher.js';
import { registerRelease } from '../modules/releases/releaseService.js';
import { PostgresOpsAuditLedger } from '../modules/audit/postgresAuditLedger.js';
import { createPrivilegedOperationService } from '../modules/audit/privilegedOperationService.js';
import { PostgresSqlExecutionStore } from '../modules/sql/postgresSqlExecutionStore.js';
import { SqlReadPreviewService } from '../modules/sql/readPreviewService.js';
import { SqlWorkerClient } from '../modules/sql/workerClient.js';
import { AccountService } from '../modules/accounts/accountService.js';
import { PostgresAccountRepository } from '../modules/accounts/postgresAccountRepository.js';
import { createHash, randomUUID } from 'node:crypto';
import { LegacyMonitoringClient } from '../modules/monitoring/legacyMonitoringClient.js';
import { PostgresRealtimeBrowserMetricsRepository } from '../modules/monitoring/postgresRealtimeBrowserMetricsRepository.js';
import { createRealtimeBrowserMetricsService } from '../modules/monitoring/realtimeBrowserMetrics.js';
import { ConfigAgentClient } from '../infrastructure/configAgentClient.js';
import { StepUpError, type StepUpBinding } from '../modules/auth/stepUpService.js';
import type { Catalog } from '../../../../packages/config-contracts/src/catalog.js';
import { VariablesService } from '../modules/variables/variablesService.js';
import {
  ConfigChangeService,
  dispatchWithCurrentPlatformSession,
  PlatformApplySessionError
} from '../modules/variables/configChangeService.js';
import {
  PostgresConfigChangeRepository,
  configFingerprint
} from '../modules/variables/postgresConfigChangeRepository.js';
import { DatabaseExplorerService } from '../modules/database/databaseExplorerService.js';
import type { PlatformDatabaseRouteDependencies } from '../modules/database/platformDatabaseRoutes.js';
import {
  createPlatformGrantService,
  opsGrantDigest,
  PostgresPlatformGrantRepository,
  type PlatformGrantService
} from '../modules/auth/platformGrantService.js';

import { createLogBatchAcceptor, createLogBatchRouter } from '../modules/logs/logBatchRoutes.js';
import { PostgresLogBatchRepository } from '../modules/logs/postgresLogBatchRepository.js';

import { type LogBatchRuntimeInput } from './logBatchWiring.js';
import { type TransactionalQueryDatabase } from './poolDatabase.js';
import { type OpsRuntimeConfig } from './runtimeConfig.js';
import type { RuntimeTelemetry } from '../telemetry/runtimeTelemetry.js';
import type { BrokerPlatformVariables } from '../broker/brokerDependencies.js';
import { markDispatchNotSent } from './freezeGate.js';

export type OpsRuntimeDatabase = TransactionalQueryDatabase;

export function createOpsApiRuntime(input: {
  config: OpsRuntimeConfig;
  database: OpsRuntimeDatabase;
  sessionPepper: string;
  rateLimitPepper: string;
  browserContextKey: string;
  authSessionPepper: string;
  passwordFingerprintPepper: string;
  legacyMonitoringHmacSecret: string;
  legacyMonitoringBaseUrl?: string;
  monitoringAllowedOrigin?: string;
  mfaEncryptionKey: Buffer;
  sqlWorker?: { socketPath: string; hmacSecret: string; auditEncryptionKey: Buffer };
  configAgent?: { client: ConfigAgentClient; catalog: Catalog };
  telemetry?: RuntimeTelemetry;
  /** OM-19b: DB write-freeze admission shared by every legacy writer route. */
  writeAdmission?: WriteAdmission;
  /** OM-21b: log batch receiver on the ingest listener; absent = POST /internal/v1/logs/batch not mounted. */
  logBatch?: LogBatchRuntimeInput;
  resolveSecret: (reference: string) => Promise<string | null>;
}): {
  app: ReturnType<typeof createOpsApi>;
  ingestApp: ReturnType<typeof createIngestOnlyApi>;
  platformGrants: PlatformGrantService;
  privilegedOperations: ReturnType<typeof createPrivilegedOperationService>;
  platformDatabase?: Omit<PlatformDatabaseRouteDependencies, 'flags' | 'admission' | 'identities'>;
  platformVariables: BrokerPlatformVariables;
} {
  const ingestStore = new PostgresIngestStore(input.database);
  const sessionRepository = new OpsSessionRepository(input.database, input.authSessionPepper);
  const stepUpRepository = new PostgresStepUpRepository(input.database);
  const stepUpService = new StepUpService({
    repository: stepUpRepository,
    encryptionKey: input.mfaEncryptionKey
  });
  const configChangeRepository = input.configAgent
    ? new PostgresConfigChangeRepository(input.database)
    : undefined;
  const platformGrants = createPlatformGrantService({
    repository: new PostgresPlatformGrantRepository(input.database),
    encryptionKey: input.mfaEncryptionKey,
    rateLimitPepper: input.rateLimitPepper,
    resolveSubject: async (_context, requested) => {
      if (requested.capability === 'variables_reveal' && requested.targetKey === 'inventory') {
        return {
          subject: {
            capability: requested.capability,
            targetKey: requested.targetKey,
            subjectDigest: opsGrantDigest(
              'ops-grant-subject-v1\nvariables_reveal\ninventory\npolicy=1'
            )
          },
          targetLabel: 'Variables inventory'
        };
      }
      if (requested.capability === 'variables_apply' && configChangeRepository) {
        const change = await configChangeRepository.getChange(requested.targetKey);
        if (
          !change ||
          change.actor.kind !== 'platform_staff' ||
          change.actor.authUid !== _context.principal.authUid ||
          change.actor.sessionRef !== _context.principal.sessionRef ||
          change.state !== 'SAVED' ||
          !change.changeDigest ||
          Date.parse(change.expiresAt) <= Date.now()
        ) {
          throw new Error('CONFIG_CHANGE_NOT_FOUND');
        }
        return {
          subject: {
            capability: requested.capability,
            targetKey: change.id,
            subjectDigest: opsGrantDigest(
              `ops-grant-subject-v1\nvariables_apply\n${change.id}\n${change.changeDigest}\npolicy=1`
            )
          },
          targetLabel: `Configuration change ${change.id.slice(0, 8)}`
        };
      }
      if (
        requested.capability === 'database_pii' &&
        (requested.targetKey === 'edutrack_production' || requested.targetKey === 'ops')
      ) {
        return {
          subject: {
            capability: requested.capability,
            targetKey: requested.targetKey,
            subjectDigest: opsGrantDigest(
              `ops-grant-subject-v1\ndatabase_pii\n${requested.targetKey}\npolicy=1`
            )
          },
          targetLabel:
            requested.targetKey === 'ops' ? 'Ops database PII' : 'Production database PII'
        };
      }
      if (
        requested.capability === 'sql_read_preview' &&
        (requested.targetKey === 'edutrack_production' || requested.targetKey === 'ops') &&
        /^[a-f0-9]{64}$/u.test(requested.subjectDigest)
      ) {
        return {
          subject: requested,
          targetLabel: `${requested.targetKey === 'ops' ? 'Ops' : 'Production'} SQL read preview`
        };
      }
      throw new Error('Platform grant subject is not available until its owner task is integrated');
    }
  });
  const privilegedOperations = createPrivilegedOperationService({
    database: input.database,
    platformGrants
  });
  const accountAuthorization = new Map<
    string,
    {
      grantId: string;
      userId: string;
      sessionId: string;
      ipHash: string;
      userAgentHash: string;
      capability: 'accounts_write';
    }
  >();
  const accountService = new AccountService({
    repository: new PostgresAccountRepository(input.database),
    stepUp: stepUpService,
    audit: new PostgresOpsAuditLedger({ database: input.database })
  });
  const monitoringClient = new LegacyMonitoringClient({
    secret: input.legacyMonitoringHmacSecret,
    ...(input.legacyMonitoringBaseUrl ? { baseUrl: input.legacyMonitoringBaseUrl } : {})
  });
  const realtimeMetrics = createRealtimeBrowserMetricsService({
    repository: new PostgresRealtimeBrowserMetricsRepository(input.database)
  });
  const variablesAuthorization = new Map<string, StepUpBinding>();
  const variableUnlockWindows = new Map<string, { startedAt: number; count: number }>();
  const variableUnlockRateLimiter = {
    allow: async (value: {
      userId: string;
      sessionId: string;
      ipHash: string;
    }): Promise<boolean> => {
      const now = Date.now();
      const key = `${value.userId}:${value.sessionId}:${value.ipHash}`;
      const current = variableUnlockWindows.get(key);
      if (!current || current.startedAt + 15 * 60 * 1_000 <= now) {
        variableUnlockWindows.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (current.count >= 5) return false;
      current.count += 1;
      return true;
    }
  };
  const variableStepUp = {
    grant: async (proof: {
      capability: 'variables_secret';
      userId: string;
      sessionId: string;
      password: string;
      totpCode: string;
      ipHash: string;
      userAgentHash: string;
    }) => {
      const { rows } = await input.database.query<{ id: string }>(
        `SELECT id FROM ops_mfa_factors
         WHERE user_id = $1 AND factor_type = 'totp' AND revoked_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [proof.userId]
      );
      const factorId = rows[0]?.id;
      if (!factorId) throw new StepUpError('STEP_UP_INVALID');
      const grant = await stepUpService.grant({
        capability: proof.capability,
        userId: proof.userId,
        sessionId: proof.sessionId,
        password: proof.password,
        factorId,
        token: proof.totpCode,
        ipHash: proof.ipHash,
        userAgentHash: proof.userAgentHash
      });
      variablesAuthorization.set(proof.sessionId, {
        grantId: grant.id,
        capability: grant.capability,
        userId: grant.userId,
        sessionId: grant.sessionId,
        ipHash: grant.ipHash,
        userAgentHash: grant.userAgentHash
      });
      return { id: grant.id, expiresAt: grant.expiresAt };
    },
    authorize: (binding: StepUpBinding) => stepUpService.authorize(binding),
    revoke: (binding: StepUpBinding) => stepUpService.revoke(binding)
  };
  const variableApplyStepUp = {
    grant: async (proof: {
      capability: 'variables_apply';
      userId: string;
      sessionId: string;
      password: string;
      totpCode: string;
      ipHash: string;
      userAgentHash: string;
      subjectDigest: string;
    }) => {
      const { rows } = await input.database.query<{ id: string }>(
        `SELECT id FROM ops_mfa_factors
         WHERE user_id = $1 AND factor_type = 'totp' AND revoked_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [proof.userId]
      );
      const factorId = rows[0]?.id;
      if (!factorId) throw new StepUpError('STEP_UP_INVALID');
      const grant = await stepUpService.grant({
        capability: proof.capability,
        userId: proof.userId,
        sessionId: proof.sessionId,
        password: proof.password,
        factorId,
        token: proof.totpCode,
        ipHash: proof.ipHash,
        userAgentHash: proof.userAgentHash,
        subjectDigest: proof.subjectDigest
      });
      return { id: grant.id, expiresAt: grant.expiresAt };
    },
    consume: (binding: {
      grantId: string;
      capability: 'variables_apply';
      userId: string;
      sessionId: string;
      ipHash: string;
      userAgentHash: string;
      subjectDigest: string;
    }) => stepUpService.consume(binding)
  };
  const sqlElevationRepository = new PostgresSqlElevationRepository(input.database);
  const nonceStore = new PostgresNonceStore(input.database);
  const browser = createBrowserIngestService({
    store: ingestStore,
    sessionPepper: input.sessionPepper,
    browserContextKeyring: { [input.config.browserContextKey.id]: input.browserContextKey },
    rateLimiter: new PostgresBrowserRateLimiter({
      database: input.database,
      pepper: input.rateLimitPepper
    })
  });
  const server = createServerIngestService({
    store: ingestStore,
    nonceStore,
    resolveSecret: input.resolveSecret,
    sessionPepper: input.sessionPepper
  });
  const objectStore = new FileObjectStore(input.config.objectStoreDirectory);
  const releases = createReleasePublisherService({
    publishers: new PostgresReleasePublisherStore(input.database),
    nonceStore,
    resolveSecret: input.resolveSecret,
    registerRelease: (manifest) =>
      registerRelease(manifest, {
        objectStore,
        repository: new PostgresReleaseRepository(input.database)
      })
  });
  const sqlWorker = input.sqlWorker
    ? new SqlWorkerClient({
        socketPath: input.sqlWorker.socketPath,
        secret: input.sqlWorker.hmacSecret
      })
    : undefined;
  const sqlExecutionStore = input.sqlWorker
    ? new PostgresSqlExecutionStore(input.database)
    : undefined;
  const sqlPreview =
    input.sqlWorker && sqlWorker && sqlExecutionStore
      ? new SqlReadPreviewService({
          elevation: sqlElevationRepository,
          executionStore: sqlExecutionStore,
          audit: new PostgresOpsAuditLedger({ database: input.database }),
          worker: sqlWorker,
          encryptionKey: input.sqlWorker.auditEncryptionKey
        })
      : undefined;

  const incidentStore = new PostgresIncidentStore(input.database);
  const configChangeService =
    input.configAgent && configChangeRepository
      ? new ConfigChangeService({
          repository: {
            createChange: (value) => configChangeRepository.createChange(value),
            findById: async (changeId) => {
              const value = await configChangeRepository.getChange(changeId);
              return value
                ? {
                    id: value.id,
                    applicationId: value.applicationId,
                    actorUserId: value.actorUserId,
                    actorSessionId: value.actorSessionId,
                    actor: value.actor,
                    state: value.state,
                    reason: value.reason,
                    changeDigest: value.changeDigest,
                    catalogVersion: value.catalogVersion,
                    manifestVersion: value.manifestVersion,
                    impactPlan: value.impactPlan,
                    version: value.version,
                    expiresAt: value.expiresAt
                  }
                : null;
            },
            replaceItems: (changeId, items) =>
              configChangeRepository.replaceItems(
                changeId,
                items.map((item) => ({
                  ...item,
                  oldValueFingerprint: item.oldValueFingerprint
                    ? configFingerprint(item.oldValueFingerprint)
                    : null,
                  newValueFingerprint: item.newValueFingerprint
                    ? configFingerprint(item.newValueFingerprint)
                    : null,
                  observedSourceFingerprint: configFingerprint(item.observedSourceFingerprint)
                }))
              ),
            updateValidation: (value) =>
              configChangeRepository.updateValidation({
                ...value,
                changeDigest: value.changeDigest,
                itemFingerprints: value.itemFingerprints.map((item) => ({
                  ...item,
                  oldValueFingerprint: item.oldValueFingerprint
                    ? configFingerprint(item.oldValueFingerprint)
                    : null,
                  newValueFingerprint: item.newValueFingerprint
                    ? configFingerprint(item.newValueFingerprint)
                    : null,
                  observedSourceFingerprint: configFingerprint(item.observedSourceFingerprint)
                }))
              }),
            markSaved: (value) => configChangeRepository.markSaved(value),
            transition: async (value) => {
              const result = await configChangeRepository.transition(value);
              return {
                id: result.changeId,
                applicationId: result.applicationId,
                actorUserId: value.actorUserId ?? null,
                actorSessionId: value.actorSessionId ?? null,
                actor: value.actor ?? {
                  kind: 'ops_user' as const,
                  userId: value.actorUserId!,
                  sessionId: value.actorSessionId!
                },
                state: result.state,
                reason: '',
                changeDigest: null,
                catalogVersion: input.configAgent!.catalog.catalogVersion,
                manifestVersion: input.configAgent!.catalog.catalogVersion,
                impactPlan: {
                  applicationId: result.applicationId,
                  sourceIds: [],
                  actionIds: [],
                  checkIds: [],
                  strategies: [],
                  counts: { items: 0, sets: 0, deletes: 0, sources: 0 },
                  warnings: [],
                  expectedEffect: 'no_runtime_action'
                },
                version: result.version,
                expiresAt: new Date(0).toISOString()
              };
            },
            listEvents: async (changeId, afterEventId) =>
              (await configChangeRepository.listEvents(changeId, afterEventId)).map((event) => ({
                ...event,
                sequence: Number(event.sequence)
              })),
            cancel: (value) => configChangeRepository.cancel(value),
            clearApplyBlock: async (value) => {
              return configChangeRepository.clearApplicationBlock({
                applicationId: value.appId,
                actorUserId: value.actorUserId,
                remediationSummary: value.remediationSummary,
                incidentId: value.incidentId
              });
            },
            blockApplication: (value) => configChangeRepository.blockApplication(value),
            findLatestRunId: (changeId) => configChangeRepository.findLatestRunId(changeId),
            findApplyRunId: (changeId) => configChangeRepository.findApplyRunId(changeId)
          },
          agent: input.configAgent.client,
          catalogVersion: input.configAgent.catalog.catalogVersion,
          manifestVersion: input.config.configAgent.enabled
            ? input.config.configAgent.expectedManifestVersion
            : input.configAgent.catalog.catalogVersion,
          draftEnabled: input.config.configAgent.enabled && input.config.configAgent.draftEnabled,
          runtimeApplyEnabled:
            input.config.configAgent.enabled && input.config.configAgent.runtimeApplyEnabled,
          buildApplyEnabled:
            input.config.configAgent.enabled && input.config.configAgent.buildApplyEnabled,
          incident: incidentStore
        })
      : undefined;

  const databaseExplorerService = sqlWorker
    ? new DatabaseExplorerService({
        worker: sqlWorker,
        audit: new PostgresOpsAuditLedger({ database: input.database }),
        stepUp: stepUpService,
        findUserTotpFactorId: async (userId: string) => {
          const { rows } = await input.database.query<{ id: string }>(
            `SELECT id FROM ops_mfa_factors
             WHERE user_id = $1 AND factor_type = 'totp' AND revoked_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
            [userId]
          );
          return rows[0]?.id ?? null;
        }
      })
    : undefined;

  const platformVariablesUnavailable = async (): Promise<never> => {
    throw Object.assign(new Error('PLATFORM_VARIABLE_SERVICE_UNAVAILABLE'), {
      code: 'PLATFORM_VARIABLE_SERVICE_UNAVAILABLE'
    });
  };
  const platformAgentActor = {
    userId: '00000000-0000-0000-0000-000000000000',
    sessionId: '00000000-0000-0000-0000-000000000000',
    role: 'ops_owner' as const,
    ipHash: `sha256:${'0'.repeat(64)}`,
    userAgentHash: `sha256:${'0'.repeat(64)}`
  };
  const platformPrincipal = (ctx: import('../../../../packages/contracts/src/platformOpsGrants.js').StaffOpsContext) => ctx.principal;
  const ownedPlatformChange = async (
    ctx: import('../../../../packages/contracts/src/platformOpsGrants.js').StaffOpsContext,
    changeId: string
  ) => {
    if (!configChangeRepository) return platformVariablesUnavailable();
    const record = await configChangeRepository.getChange(changeId);
    if (
      !record || record.actor.kind !== 'platform_staff' ||
      record.actor.authUid !== ctx.principal.authUid ||
      record.actor.sessionRef !== ctx.principal.sessionRef
    ) throw Object.assign(new Error('CONFIG_CHANGE_NOT_FOUND'), { code: 'CONFIG_CHANGE_NOT_FOUND' });
    return record;
  };
  const configApplySubjectDigest = (changeId: string, digest: string) => opsGrantDigest(
    `ops-grant-subject-v1\nvariables_apply\n${changeId}\n${digest}\npolicy=1`
  );
  const platformVariables: BrokerPlatformVariables = {
    operationsReady: Boolean(input.configAgent && configChangeRepository && configChangeService),
    getCatalog: async () => {
      if (!input.configAgent) return platformVariablesUnavailable();
      return input.configAgent.catalog;
    },
    getVariableInventory: async ({ ctx, grantId, signal }) => {
      if (!input.configAgent) return platformVariablesUnavailable();
      const subjectDigest = opsGrantDigest(
        'ops-grant-subject-v1\nvariables_reveal\ninventory\npolicy=1'
      );
      const operationId = randomUUID();
      const subject = { capability: 'variables_reveal' as const, targetKey: 'inventory', subjectDigest };
      await privilegedOperations.admitPrivilegedOperation({
        operationId,
        actor: platformPrincipal(ctx),
        action: 'variables_reveal',
        safeTarget: 'inventory',
        subjectDigest,
        requestId: ctx.requestId,
        grant: { grantId, expiresAt: ctx.deadline.toISOString(), subject, reusable: true },
        grantContext: ctx
      });
      try {
        const value = await input.configAgent.client.readInventory(platformAgentActor, {}, signal);
        await privilegedOperations.completePrivilegedOperation({
          operationId, phase: 'succeeded', resultCode: 'INVENTORY_REVEALED', observedAt: new Date()
        });
        return value;
      } catch (error) {
        await privilegedOperations.completePrivilegedOperation({
          operationId, phase: 'failed', resultCode: 'INVENTORY_REVEAL_FAILED', observedAt: new Date()
        });
        throw error;
      }
    },
    createConfigChange: async ({ ctx, body }) => {
      if (!configChangeService) return platformVariablesUnavailable();
      return configChangeService.createDraft({
        principal: platformPrincipal(ctx),
        applicationId: String(body.appId ?? ''),
        reason: String(body.reason ?? ''),
        ...(typeof body.supersedesChangeId === 'string' ? { supersedesChangeId: body.supersedesChangeId } : {})
      });
    },
    updateConfigChangeItems: async ({ ctx, changeId, body }) => {
      if (!configChangeService) return platformVariablesUnavailable();
      return configChangeService.replaceItems({
        principal: platformPrincipal(ctx), changeId, body: body as never
      });
    },
    validateConfigChange: async ({ ctx, changeId, body }) => {
      if (!configChangeService) return platformVariablesUnavailable();
      await ownedPlatformChange(ctx, changeId);
      return configChangeService.validate({ principal: platformPrincipal(ctx), body: body as never });
    },
    saveConfigChange: async ({ ctx, changeId, body }) => {
      if (!configChangeService) return platformVariablesUnavailable();
      await ownedPlatformChange(ctx, changeId);
      return configChangeService.save({ principal: platformPrincipal(ctx), body: body as never });
    },
    findPlatformConfigApply: async ({ ctx, changeId }) => {
      if (!configChangeRepository) return platformVariablesUnavailable();
      const record = await ownedPlatformChange(ctx, changeId);
      const run = await input.database.transaction((tx) =>
        configChangeRepository.findConfigRunByChange(tx, changeId)
      );
      if (!run) return null;
      const state = record.state === 'COMPLETED' ? 'succeeded'
        : record.state === 'ROLLED_BACK' ? 'rolled_back'
          : record.state === 'ROLLBACK_FAILED' ? 'rollback_failed'
            : record.state === 'APPLYING' || record.state === 'SNAPSHOTTED' || record.state === 'WRITTEN' ||
              record.state === 'ACTION_RUNNING' || record.state === 'HEALTH_CHECKING' || record.state === 'ROLLING_BACK'
              ? 'running' : 'unknown';
      return { operationId: run.operationId, runId: run.runId, state };
    },
    applyPlatformConfigChange: async ({ ctx, changeId, grantId, reservationId, recheckSession }) => {
      if (!input.configAgent || !configChangeRepository || !configChangeService || !input.writeAdmission) {
        return platformVariablesUnavailable();
      }
      let admitted: { operationId: string; runId: string; changeDigest: string; version: number; existing: boolean };
      try {
        admitted = await input.database.transaction(async (tx) => {
          const record = await configChangeRepository.getChangeWithinTransaction(tx, changeId, true);
          if (
            !record || record.actor.kind !== 'platform_staff' ||
            record.actor.authUid !== ctx.principal.authUid || record.actor.sessionRef !== ctx.principal.sessionRef ||
            !record.changeDigest
          ) throw Object.assign(new Error('CONFIG_CHANGE_INVALID_STATE'), { code: 'CONFIG_CHANGE_INVALID_STATE' });
          const existing = await configChangeRepository.findConfigRunByChange(tx, changeId);
          if (existing) {
            if (existing.changeDigest !== record.changeDigest) {
              throw Object.assign(new Error('CONFIG_APPLY_RUN_CONFLICT'), { code: 'CONFIG_APPLY_RUN_CONFLICT' });
            }
            if (existing.reservationId !== reservationId) {
              await configChangeRepository.finishUnclaimedConfigReservation(tx, reservationId, changeId);
            }
            return {
              operationId: existing.operationId, runId: existing.runId,
              changeDigest: existing.changeDigest, version: record.version, existing: true
            };
          }
          if (record.state !== 'SAVED' || Date.parse(record.expiresAt) <= Date.now()) {
            throw Object.assign(new Error('CONFIG_CHANGE_INVALID_STATE'), { code: 'CONFIG_CHANGE_INVALID_STATE' });
          }
          const operationId = randomUUID();
          const runId = randomUUID();
          const subjectDigest = configApplySubjectDigest(changeId, record.changeDigest);
          const subject = { capability: 'variables_apply' as const, targetKey: changeId, subjectDigest };
          await privilegedOperations.admitPrivilegedOperationWithinTransaction(tx, {
            operationId,
            runId,
            actor: platformPrincipal(ctx),
            action: 'variables_apply',
            safeTarget: changeId,
            subjectDigest,
            requestId: ctx.requestId,
            grant: { grantId, expiresAt: ctx.deadline.toISOString(), subject, reusable: false },
            grantContext: ctx
          });
          const reserved = await configChangeRepository.reserveConfigRun({
            tx, operationId, runId, changeId, changeDigest: record.changeDigest, reservationId
          });
          if (reserved !== 'reserved') throw Object.assign(new Error('CONFIG_APPLY_RUN_CONFLICT'), { code: 'CONFIG_APPLY_RUN_CONFLICT' });
          const started = await configChangeRepository.startPlatformApplyWithinTransaction({
            tx, changeId, applicationId: record.applicationId, runId,
            actor: platformPrincipal(ctx), expectedVersion: record.version,
            transitionId: randomUUID(), eventId: randomUUID()
          });
          return { operationId, runId, changeDigest: record.changeDigest, version: started.version, existing: false };
        });
      } catch (error) {
        if (error instanceof Error) throw markDispatchNotSent(error);
        throw error;
      }
      if (admitted.existing) {
        return { operationId: admitted.operationId, runId: admitted.runId, state: 'running' as const };
      }

      const failBeforeDispatch = async (resultCode: string): Promise<void> => {
        const current = await configChangeRepository.getChange(changeId);
        if (current?.state === 'APPLYING') {
          const rollingBack = await configChangeRepository.transition({
            changeId,
            applicationId: current.applicationId,
            transitionId: randomUUID(),
            eventId: randomUUID(),
            runId: admitted.runId,
            actor: platformPrincipal(ctx),
            expectedVersion: current.version,
            to: 'ROLLING_BACK',
            resultCode
          });
          await configChangeRepository.transition({
            changeId,
            applicationId: rollingBack.applicationId,
            transitionId: randomUUID(),
            eventId: randomUUID(),
            runId: admitted.runId,
            actor: platformPrincipal(ctx),
            expectedVersion: rollingBack.version,
            to: 'ROLLED_BACK',
            resultCode,
            rollbackResult: 'not_started'
          });
        }
        await privilegedOperations.completePrivilegedOperation({
          operationId: admitted.operationId,
          phase: 'failed',
          resultCode,
          observedAt: new Date()
        });
      };

      try {
        await dispatchWithCurrentPlatformSession({
          principal: platformPrincipal(ctx),
          recheckSession,
          dispatch: () => input.configAgent!.client.applyPlatformChange({
            operationId: admitted.operationId,
            runId: admitted.runId,
            changeId,
            expectedDigest: admitted.changeDigest,
            actor: platformPrincipal(ctx)
          })
        });
      } catch (error) {
        if (error instanceof PlatformApplySessionError) {
          await failBeforeDispatch(error.code === 'SESSION_CHECK_UNAVAILABLE' ? error.code : 'SESSION_REVOKED');
          throw markDispatchNotSent(error);
        }
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (/^AGENT_CONNECT_(?:FAILED|TIMEOUT)$/u.test(code)) {
          await failBeforeDispatch('AGENT_NOT_SENT');
          if (error instanceof Error) throw markDispatchNotSent(error);
          throw markDispatchNotSent(new Error('AGENT_CONNECT_FAILED'));
        }
        throw error;
      }
      void (async () => {
        for (let attempt = 0; attempt < 300; attempt += 1) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 1_000);
            timer.unref?.();
          });
          try {
            const status = await configChangeService.status({
              principal: platformPrincipal(ctx), body: { changeId }
            });
            if (!['COMPLETED', 'ROLLED_BACK', 'ROLLBACK_FAILED'].includes(status.state)) continue;
            await privilegedOperations.completePrivilegedOperation({
              operationId: admitted.operationId,
              phase: status.state === 'COMPLETED' ? 'succeeded' : 'failed',
              resultCode: `CONFIG_${status.state}`,
              observedAt: new Date()
            });
            return;
          } catch {
            // Agent recovery and database reconciliation remain authoritative after transient loss.
          }
        }
      })().catch(() => undefined);
      return { operationId: admitted.operationId, runId: admitted.runId, state: 'requested' as const };
    },
    getConfigChange: async ({ ctx, changeId }) => {
      const record = await ownedPlatformChange(ctx, changeId);
      return {
        changeId: record.id, applicationId: record.applicationId, state: record.state,
        reason: record.reason, changeDigest: record.changeDigest, impactPlan: record.impactPlan,
        version: record.version, expiresAt: record.expiresAt
      };
    },
    getConfigChangeEvents: async ({ ctx, changeId, afterEventId }) => {
      if (!configChangeService) return platformVariablesUnavailable();
      await ownedPlatformChange(ctx, changeId);
      const status = await configChangeService.status({
        principal: platformPrincipal(ctx), body: { changeId, ...(afterEventId ? { afterEventId } : {}) }
      });
      return {
        state: status.state, sequence: status.sequence,
        events: status.events.map((event) => ({
          eventId: event.eventId, sequence: event.sequence, state: event.state,
          reasonCode: event.reasonCode, occurredAt: event.occurredAt
        }))
      };
    },
    deleteConfigChange: async ({ ctx, changeId }) => {
      if (!configChangeService) return platformVariablesUnavailable();
      await ownedPlatformChange(ctx, changeId);
      return configChangeService.cancel({
        principal: platformPrincipal(ctx), body: { changeId, eventId: randomUUID() }
      }).then(() => undefined);
    }
  };

  if (configChangeRepository && configChangeService && input.configAgent) {
    const reconcilePendingPlatformApplies = async (): Promise<void> => {
      const pending = await configChangeRepository.listPendingApplyOperations();
      for (const item of pending) {
        if (item.actor.kind !== 'platform_staff') continue;
        try {
          const status = await configChangeService.status({
            principal: item.actor,
            body: { changeId: item.changeId }
          });
          if (!['COMPLETED', 'ROLLED_BACK', 'ROLLBACK_FAILED'].includes(status.state)) continue;
          await privilegedOperations.completePrivilegedOperation({
            operationId: item.operationId,
            phase: status.state === 'COMPLETED' ? 'succeeded' : 'failed',
            resultCode: `CONFIG_${status.state}`,
            observedAt: new Date()
          });
        } catch {
          // A disconnected agent or database leaves the requested operation pending for the next pass.
        }
      }
    };
    const timer = setInterval(() => {
      void reconcilePendingPlatformApplies().catch(() => undefined);
    }, 5_000);
    timer.unref?.();
    void reconcilePendingPlatformApplies().catch(() => undefined);
  }

  const ingest = { browser, server, browserCorsOrigins: input.config.browserCorsOrigins };
  return {
    platformGrants,
    privilegedOperations,
    ...(sqlWorker ? { platformDatabase: { worker: sqlWorker, operations: privilegedOperations } } : {}),
    platformVariables,
    // Dedicated ingest-only listener (3102): same services as the legacy app, no other route.
    ingestApp: createIngestOnlyApi({
      ingest,
      releases,
      ingress: resolveIngestIngress,
      ingestProvenance: { database: input.database },
      ...(input.telemetry ? { telemetry: input.telemetry } : {}),
      ...(input.logBatch
        ? {
            logsBatch: createLogBatchRouter({
              accept: createLogBatchAcceptor({
                secret: input.logBatch.secret,
                nonceStore: new PostgresNonceStore(input.database),
                sources: input.logBatch.sources,
                quota: input.config.logQuota,
                repository: new PostgresLogBatchRepository(input.database),
                readFreeBytes: input.logBatch.readFreeBytes
              })
            })
          }
        : {}),
      trustedProxy: 'loopback'
    }),
    app: createOpsApi({
      ingest,
      ingress: resolveIngestIngress,
      ingestProvenance: { database: input.database },
      ...(input.telemetry ? { telemetry: input.telemetry } : {}),
      releases,
      auth: {
        service: new OpsAuthService({
          repository: new PostgresOpsAuthRepository(input.database),
          sessionPepper: input.authSessionPepper,
          mfaEncryptionKey: input.mfaEncryptionKey
        }),
        hashClientIp: (ip) =>
          createHash('sha256').update(`${ip}${input.rateLimitPepper}`).digest('hex'),
        session: {
          authorize: (request) =>
            authorizeOpsSession({
              ...request,
              sessionPepper: input.authSessionPepper,
              repository: sessionRepository
            }),
          revoke: async (sessionId) => {
            await sessionRepository.revokeById(sessionId, 'LOGOUT');
            await stepUpService.revokeSessionDatabasePii(sessionId);
          }
        },
        sqlElevation: new SqlElevationService({
          repository: sqlElevationRepository,
          encryptionKey: input.mfaEncryptionKey
        }),
        bootstrap: new TotpEnrollmentService({
          encryptionKey: input.mfaEncryptionKey,
          passwordFingerprintPepper: input.passwordFingerprintPepper,
          repository: new PostgresTotpEnrollmentRepository(input.database)
        }),
        stepUp: {
          grant: async (proof) => {
            const grant = await stepUpService.grant(proof);
            accountAuthorization.set(grant.sessionId, {
              grantId: grant.id,
              userId: grant.userId,
              sessionId: grant.sessionId,
              ipHash: grant.ipHash,
              userAgentHash: grant.userAgentHash,
              capability: 'accounts_write'
            });
            return { id: grant.id, expiresAt: grant.expiresAt };
          }
        }
      },
      accounts: {
        service: accountService,
        session: {
          authorize: (request) =>
            authorizeOpsSession({
              ...request,
              sessionPepper: input.authSessionPepper,
              repository: sessionRepository
            })
        },
        resolveAuthorization: (principal, request) => {
          const stored = accountAuthorization.get(principal.sessionId);
          if (!stored) return null;
          const userAgent = request.get('user-agent') ?? 'unknown';
          return {
            ...stored,
            ipHash: createHash('sha256')
              .update(
                `${request.ip || request.socket.remoteAddress || 'unknown'}${input.rateLimitPepper}`
              )
              .digest('hex'),
            userAgentHash: createHash('sha256').update(userAgent, 'utf8').digest('hex')
          };
        }
      },
      monitoring: {
        ...(input.writeAdmission ? { admission: input.writeAdmission } : {}),
        client: monitoringClient,
        realtimeMetrics,
        ...(input.monitoringAllowedOrigin ? { allowedOrigin: input.monitoringAllowedOrigin } : {}),
        session: {
          authorize: (request) =>
            authorizeOpsSession({
              ...request,
              sessionPepper: input.authSessionPepper,
              repository: sessionRepository
            })
        }
      },
      ...(input.configAgent
        ? {
            variables: {
              service: new VariablesService({
                client: input.configAgent.client,
                catalog: input.configAgent.catalog,
                audit: new PostgresOpsAuditLedger({ database: input.database })
              }),
              session: {
                authorize: (request: {
                  cookieHeader?: string;
                  csrfToken?: string;
                  mutation: boolean;
                }) =>
                  authorizeOpsSession({
                    ...request,
                    sessionPepper: input.authSessionPepper,
                    repository: sessionRepository
                  })
              },
              stepUp: variableStepUp,
              audit: new PostgresOpsAuditLedger({ database: input.database }),
              hashClientIp: (ip: string) =>
                createHash('sha256').update(`${ip}${input.rateLimitPepper}`).digest('hex'),
              rateLimiter: variableUnlockRateLimiter
            }
          }
        : {}),
      ...(input.configAgent && configChangeService
        ? {
            configChanges: {
              ...(input.writeAdmission ? { admission: input.writeAdmission } : {}),
              service: configChangeService,
              session: {
                authorize: (request: {
                  cookieHeader?: string;
                  csrfToken?: string;
                  mutation: boolean;
                }) =>
                  authorizeOpsSession({
                    ...request,
                    sessionPepper: input.authSessionPepper,
                    repository: sessionRepository
                  })
              },
              stepUp: variableApplyStepUp,
              accountsWriteStepUp: {
                resolve: (principal, request) => {
                  const stored = accountAuthorization.get(principal.sessionId);
                  if (!stored || stored.userId !== principal.userId) return null;
                  const userAgent = request.get('user-agent') ?? 'unknown';
                  const ipHash = createHash('sha256')
                    .update(
                      `${request.ip || request.socket.remoteAddress || 'unknown'}${input.rateLimitPepper}`
                    )
                    .digest('hex');
                  const userAgentHash = createHash('sha256')
                    .update(userAgent, 'utf8')
                    .digest('hex');
                  if (stored.ipHash !== ipHash || stored.userAgentHash !== userAgentHash)
                    return null;
                  return stored;
                },
                consume: (binding) => stepUpService.consume(binding)
              },
              hashClientIp: (ip: string) =>
                createHash('sha256').update(`${ip}${input.rateLimitPepper}`).digest('hex'),
              allowedOrigin: input.config.browserCorsOrigins[0] ?? 'https://man.thienuy.edu.vn'
            }
          }
        : {}),
      issues: {
        ...(input.writeAdmission ? { admission: input.writeAdmission } : {}),
        authorize: (request) =>
          authorizeOpsSession({
            ...request,
            sessionPepper: input.authSessionPepper,
            repository: sessionRepository
          }),
        inbox: new PostgresIssueInbox(input.database),
        workflow: new PostgresIssueWorkflow(input.database)
      },
      incidents: {
        ...(input.writeAdmission ? { admission: input.writeAdmission } : {}),
        authorize: (request) =>
          authorizeOpsSession({
            ...request,
            sessionPepper: input.authSessionPepper,
            repository: sessionRepository
          }),
        incidents: incidentStore
      },
      ...(sqlWorker && databaseExplorerService
        ? {
            database: {
              service: databaseExplorerService,
              authorize: (request) =>
                authorizeOpsSession({
                  ...request,
                  sessionPepper: input.authSessionPepper,
                  repository: sessionRepository
                }),
              hashClientIp: (ip: string) =>
                createHash('sha256').update(`${ip}${input.rateLimitPepper}`).digest('hex')
            },
            sql: {
              authorize: (request) =>
                authorizeOpsSession({
                  ...request,
                  sessionPepper: input.authSessionPepper,
                  repository: sessionRepository
                }),
              worker: sqlWorker,
              ...(sqlPreview ? { preview: sqlPreview } : {}),
              ...(sqlExecutionStore ? { history: sqlExecutionStore } : {})
            }
          }
        : {}),
      trustedProxy: 'loopback'
    })
  };
}
