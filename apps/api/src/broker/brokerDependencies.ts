// Dependency shapes of the Ops broker (ops-merge P1 OM-12b).
// The services below are owned by other tasks that are NOT merged into this branch yet. Each is an opaque
// placeholder with the name given by the plan; the owning task replaces it with its real interface
// (OM-16 issues, OM-13 workflow, OM-18 monitoring/zalo clients, OM-19b freeze gate, OM-17/18 flags).
import type { BrokerAuthorizer } from './platformAuthorizer.js';

/** TODO(OM-17/18): feature flag reader. */
export type FlagReader = Record<string, unknown>;
/** TODO(OM-16): issue read services. */
export type BrokerIssuesService = Record<string, unknown>;
/** TODO(OM-13): ack/resolve/comment/assign workflow. */
export type BrokerWorkflowService = Record<string, unknown>;
/** TODO(OM-18): MonitoringClientV2. */
export type MonitoringClientV2 = Record<string, unknown>;
/** TODO(OM-17/18): ZaloLinkClientV2. */
export type ZaloLinkClientV2 = Record<string, unknown>;
/** TODO(OM-19b): FreezeGate. */
export type FreezeGate = Record<string, unknown>;

export type BrokerDependencies = {
  authorize: BrokerAuthorizer;
  flags: FlagReader;
  issues: BrokerIssuesService;
  workflow: BrokerWorkflowService;
  monitoring: MonitoringClientV2;
  zalo: ZaloLinkClientV2;
  freeze: FreezeGate;
};
