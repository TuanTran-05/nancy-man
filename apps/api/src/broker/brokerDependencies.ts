// Dependency shapes of the Ops broker. Real implementations: PostgresIssueInbox / PostgresIssueWorkflow (OM-16/OM-13),
// MonitoringClientV2 (OM-18, also the Zalo link client), the realtime metrics service, the OM-13 flag table and the
// OM-19b write admission.
import type { OpsPrincipalRef } from '../../../../packages/contracts/src/opsPrincipal.js';
import type { WriteAdmission } from '../runtime/freezeGate.js';
import type { RealtimeBrowserMetricsFilters } from '../modules/monitoring/realtimeBrowserMetrics.js';
import type { IssueInboxFilter } from '../modules/issues/postgresIssueInbox.js';
import type {
  LogQuery,
  LogQueryPage,
  LogSourceCoverage,
  LogTailPage
} from '../../../../packages/contracts/src/opsLogs.js';
import type { querySourceLogs } from '../logagent/reader.js';
import type { BrokerAuthorizer, BrokerSessionRecheck } from './platformAuthorizer.js';
import type { PlatformTotpRouteDependencies } from '../modules/auth/platformTotpRoutes.js';
import type { BrokerPrivilegedAuditReader } from '../modules/audit/privilegedAuditRoutes.js';
import type { PlatformDatabaseRouteDependencies } from '../modules/database/platformDatabaseRoutes.js';
import type { StaffOpsContext } from '../../../../packages/contracts/src/platformOpsGrants.js';

/** Reads ops_feature_flags; every key of the §F catalogue is present (missing rows read as false). */
export type FlagReader = { read(): Promise<Record<string, boolean>> };

export type BrokerIssuesService = {
  list(input: {
    limit: number;
    cursor?: string;
    filter?: IssueInboxFilter;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ issues: unknown[]; nextCursor: string | null }>;
  detail(issueId: string): Promise<unknown | null>;
};

export type IssueStatus = 'acknowledged' | 'investigating' | 'resolved' | 'ignored';
export type BrokerWorkflowService = {
  transition(input: {
    issueId: string;
    status: IssueStatus;
    actor: OpsPrincipalRef;
  }): Promise<boolean>;
  assign(input: {
    issueId: string;
    actor: OpsPrincipalRef;
    assignee: OpsPrincipalRef | null;
  }): Promise<boolean>;
  comment(input: { issueId: string; comment: string; actor: OpsPrincipalRef }): Promise<boolean>;
};

export type BrokerMonitoringService = {
  getOverview(principal: OpsPrincipalRef): Promise<unknown>;
  getInfrastructureHistory(
    principal: OpsPrincipalRef,
    range: '1h' | '24h' | '7d'
  ): Promise<unknown>;
  acknowledgeIncident(
    principal: OpsPrincipalRef,
    input: { incidentId: string; note: string }
  ): Promise<unknown>;
};

export type BrokerRealtimeService = {
  read(filters: RealtimeBrowserMetricsFilters): Promise<unknown>;
};

export type BrokerZaloService = {
  getZaloLink(principal: OpsPrincipalRef): Promise<unknown>;
  createZaloLinkCode(principal: OpsPrincipalRef): Promise<unknown>;
  disableZaloLink(principal: OpsPrincipalRef): Promise<void>;
};

/** FK target of every dual-principal actor column: registers/refreshes the vps staff identity. */
export type BrokerIdentityStore = {
  upsert(authUid: string, displayName: string | null): Promise<void>;
};

export type BrokerLogQueryService = {
  queryIndexed(query: LogQuery, signal: AbortSignal): Promise<LogQueryPage>;
  queryCoverage(signal: AbortSignal): Promise<readonly LogSourceCoverage[]>;
  queryTail(input: { sourceId: string; after?: string }, signal: AbortSignal): Promise<LogTailPage>;
  querySource: typeof querySourceLogs;
  resolveIssue(
    issueId: string,
    signal: AbortSignal
  ): Promise<{ occurredAt: string; requestId?: string } | null>;
};

export type BrokerExportAudit = {
  append(input: {
    actor: OpsPrincipalRef;
    action: string;
    subjectType: string;
    subjectId: string;
    requestId?: string;
    metadata: Record<string, unknown>;
  }): Promise<unknown>;
};

/** Platform-facing variables/config API. Values and write admission stay behind this service boundary. */
export type BrokerPlatformVariables = {
  /** False means OM-37 transaction/audit and the v2 Config Agent adapter are not ready. */
  operationsReady?: boolean;
  getCatalog(ctx: StaffOpsContext): Promise<unknown>;
  getVariableInventory(input: { ctx: StaffOpsContext; grantId: string; signal: AbortSignal }): Promise<unknown>;
  createConfigChange(input: { ctx: StaffOpsContext; body: Record<string, unknown> }): Promise<unknown>;
  updateConfigChangeItems(input: {
    ctx: StaffOpsContext;
    changeId: string;
    body: Record<string, unknown>;
  }): Promise<unknown>;
  validateConfigChange(input: {
    ctx: StaffOpsContext;
    changeId: string;
    body: Record<string, unknown>;
  }): Promise<unknown>;
  saveConfigChange(input: {
    ctx: StaffOpsContext;
    changeId: string;
    body: Record<string, unknown>;
  }): Promise<unknown>;
  applyPlatformConfigChange(input: {
    ctx: StaffOpsContext;
    changeId: string;
    grantId: string;
    reservationId: string;
    recheckSession: () => ReturnType<BrokerSessionRecheck>;
  }): Promise<{
    operationId: string;
    runId: string;
    state: 'requested' | 'running' | 'succeeded' | 'rolled_back' | 'rollback_failed' | 'unknown';
  }>;
  findPlatformConfigApply?(input: {
    ctx: StaffOpsContext;
    changeId: string;
  }): Promise<{
    operationId: string;
    runId: string;
    state: 'requested' | 'running' | 'succeeded' | 'rolled_back' | 'rollback_failed' | 'unknown';
  } | null>;
  getConfigChange(input: { ctx: StaffOpsContext; changeId: string }): Promise<unknown>;
  getConfigChangeEvents(input: {
    ctx: StaffOpsContext;
    changeId: string;
    afterEventId?: string;
  }): Promise<{
    state: string;
    sequence: number;
    events: readonly Readonly<{
      eventId: string;
      sequence: number;
      state: string;
      reasonCode: string;
      occurredAt: string;
    }>[];
  }>;
  deleteConfigChange(input: { ctx: StaffOpsContext; changeId: string }): Promise<void>;
};

export type BrokerDependencies = {
  authorize: BrokerAuthorizer;
  recheckSession?: BrokerSessionRecheck;
  logQueries?: BrokerLogQueryService;
  /** Required for the streaming export routes; omitted only by older unit fixtures. */
  exportAudit?: BrokerExportAudit;
  flags: FlagReader;
  issues: BrokerIssuesService;
  workflow: BrokerWorkflowService;
  monitoring: BrokerMonitoringService;
  realtime: BrokerRealtimeService;
  zalo: BrokerZaloService;
  identities: BrokerIdentityStore;
  /** OM-19b; absent only in tests of unrelated behaviour (production wiring always passes it when the gate is on). */
  admission?: WriteAdmission;
  /** Direct staff-cookie routes for OM-32; never forwarded through the assertion/BFF path. */
  platformTotp?: PlatformTotpRouteDependencies;
  /** OM-35 projection reader supplied when the OM-37 privileged audit model is integrated. */
  privilegedAudit?: BrokerPrivilegedAuditReader;
  /** OM-34 staff database explorer and read-only SQL preview handlers. */
  platformDatabase?: Omit<PlatformDatabaseRouteDependencies, 'flags' | 'admission' | 'identities'>;
  /** OM-33 Platform staff variables/config routes; omitted until the audited service is ready. */
  platformVariables?: BrokerPlatformVariables;
};
