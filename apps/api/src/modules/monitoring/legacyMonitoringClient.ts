import { randomUUID } from 'node:crypto';
import type { OpsRole } from '../../../../../packages/security/src/sessions.js';
import {
  parseMonitoringPrincipal,
  signLegacyMonitoringRequest,
  type LegacyMonitoringRole
} from '../../../../../packages/contracts/src/legacyMonitoringProtocol.js';
import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';

type Principal = { userId: string; role: LegacyMonitoringRole };
type RequestOptions = { signal?: AbortSignal };
type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function assertLoopbackBaseUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/') {
    throw new Error('Legacy monitoring adapter must be loopback-only');
  }
  return parsed.origin;
}

export class LegacyMonitoringClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => Date;
  private readonly nonce: () => string;

  constructor(input: {
    secret: string;
    baseUrl?: string;
    fetchImpl?: FetchLike;
    now?: () => Date;
    nonce?: () => string;
  }) {
    if (!input.secret) throw new Error('Legacy monitoring secret is required');
    this.baseUrl = assertLoopbackBaseUrl(input.baseUrl ?? 'http://127.0.0.1:3101/');
    this.fetchImpl = input.fetchImpl ?? fetch;
    this.now = input.now ?? (() => new Date());
    this.nonce = input.nonce ?? randomUUID;
    this.secret = input.secret;
  }

  private readonly secret: string;

  async getOverview(principal: Principal): Promise<unknown> {
    return this.request('/internal/v1/monitoring/overview', 'GET', undefined, principal);
  }

  async getInfrastructureHistory(
    input: Principal & { range: '1h' | '24h' | '7d' | '30d' }
  ): Promise<unknown> {
    return this.request(
      `/internal/v1/monitoring/infrastructure/history?range=${input.range}`,
      'GET',
      undefined,
      input
    );
  }

  async acknowledgeIncident(
    input: Principal & { incidentId: string; note: string }
  ): Promise<unknown> {
    return this.request(
      '/internal/v1/monitoring/incidents/ack',
      'POST',
      { incidentId: input.incidentId, note: input.note },
      input
    );
  }

  /** OM-19b: ops-web link-write barrier snapshot used by `edutrack-ops freeze wait-drain`. */
  async getZaloLink(principal: Principal): Promise<unknown> {
    return this.request('/internal/v1/monitoring/zalo/link', 'GET', undefined, principal);
  }

  async createZaloLinkCode(principal: Principal): Promise<unknown> {
    return this.request('/internal/v1/monitoring/zalo/link-code', 'POST', {}, principal);
  }

  async disableZaloLink(principal: Principal): Promise<void> {
    await this.request('/internal/v1/monitoring/zalo/unlink', 'POST', {}, principal);
  }

  private async request(
    path: string,
    method: 'GET' | 'POST',
    payload: Record<string, unknown> | undefined,
    principal: Principal
  ): Promise<unknown> {
    const rawBody = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = this.now().toISOString();
    const nonce = this.nonce();
    const signature = signLegacyMonitoringRequest({
      secret: this.secret,
      method,
      path,
      timestamp,
      nonce,
      rawBody,
      userId: principal.userId,
      role: principal.role
    });
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      ...(payload === undefined ? {} : { body: rawBody }),
      headers: {
        accept: 'application/json',
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        'X-Ops-Internal-Timestamp': timestamp,
        'X-Ops-Internal-Nonce': nonce,
        'X-Ops-Internal-Signature': signature,
        'X-Ops-Principal-Id': principal.userId,
        'X-Ops-Principal-Role': principal.role
      }
    });
    if (!response.ok) throw new Error('LEGACY_MONITORING_UNAVAILABLE');
    if (response.status === 204) return undefined;
    return response.json();
  }
}

export type LegacyMonitoringPrincipal = Principal & { role: OpsRole };

/**
 * Protocol v2 client (Platform console broker). The principal is namespaced (`platform_staff:<authUid>`
 * or `ops_user:<uuid>`) and covered by the signature. Role is fixed to ops_owner: every admin has
 * monitoring access (USER-DECISIONS U1) and the broker has already authorized the principal.
 * Release order: ops-web (receiver accepts v1+v2) first, then API.
 */
export class MonitoringClientV2 {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => Date;
  private readonly nonce: () => string;
  private readonly secret: string;

  constructor(input: {
    secret: string;
    baseUrl?: string;
    fetchImpl?: FetchLike;
    now?: () => Date;
    nonce?: () => string;
  }) {
    if (!input.secret) throw new Error('Legacy monitoring secret is required');
    this.baseUrl = assertLoopbackBaseUrl(input.baseUrl ?? 'http://127.0.0.1:3101/');
    this.fetchImpl = input.fetchImpl ?? fetch;
    this.now = input.now ?? (() => new Date());
    this.nonce = input.nonce ?? randomUUID;
    this.secret = input.secret;
  }

  getOverview(p: OpsPrincipalRef, options: RequestOptions = {}): Promise<unknown> {
    return this.request('/internal/v1/monitoring/overview', 'GET', undefined, p, [], options);
  }

  /** OM-2B: per day/route/version call counts (`status --protocol`, OM-54 gate). */
  getProtocolStats(p: OpsPrincipalRef, options: RequestOptions = {}): Promise<unknown> {
    return this.request('/internal/v1/monitoring/protocol-stats', 'GET', undefined, p, [], options);
  }

  getInfrastructureHistory(
    p: OpsPrincipalRef,
    range: '1h' | '24h' | '7d' | '30d'
  ): Promise<unknown> {
    return this.request(
      `/internal/v1/monitoring/infrastructure/history?range=${range}`,
      'GET',
      undefined,
      p
    );
  }

  acknowledgeIncident(
    p: OpsPrincipalRef,
    input: { incidentId: string; note: string }
  ): Promise<unknown> {
    return this.request(
      '/internal/v1/monitoring/incidents/ack',
      'POST',
      { incidentId: input.incidentId, note: input.note },
      p
    );
  }

  /** OM-19b: ops-web freeze barrier snapshot read by `edutrack-ops freeze wait-drain` (v2 only). */
  getFreezeDrain(p: OpsPrincipalRef): Promise<unknown> {
    return this.request('/internal/v1/monitoring/freeze-drain', 'GET', undefined, p);
  }

  getZaloLink(p: OpsPrincipalRef): Promise<unknown> {
    return this.request('/internal/v1/monitoring/zalo/link', 'GET', undefined, p);
  }

  createZaloLinkCode(p: OpsPrincipalRef): Promise<unknown> {
    return this.request('/internal/v1/monitoring/zalo/link-code', 'POST', {}, p);
  }

  async disableZaloLink(p: OpsPrincipalRef): Promise<void> {
    await this.request('/internal/v1/monitoring/zalo/unlink', 'POST', {}, p);
  }

  /** OM-17: pair a legacy man account with a Platform staff auth uid (ops_user principal only). */
  async setZaloPrincipalMapping(
    p: OpsPrincipalRef,
    input: { legacyPrincipalId: string; platformAuthUid: string }
  ): Promise<{ outcome: 'created' | 'unchanged' | 'conflict' }> {
    return (await this.request(
      '/internal/v1/monitoring/zalo/principal-mapping',
      'POST',
      { legacyPrincipalId: input.legacyPrincipalId, platformAuthUid: input.platformAuthUid },
      p,
      [409]
    )) as { outcome: 'created' | 'unchanged' | 'conflict' };
  }

  private async request(
    path: string,
    method: 'GET' | 'POST',
    payload: Record<string, unknown> | undefined,
    principal: OpsPrincipalRef,
    acceptedErrorStatuses: readonly number[] = [],
    options: RequestOptions = {}
  ): Promise<unknown> {
    const id = principal.kind === 'platform_staff' ? principal.authUid : principal.userId;
    const namespaced = `${principal.kind}:${id}`;
    if (!parseMonitoringPrincipal(namespaced)) throw new Error('INVALID_PRINCIPAL');
    const role: LegacyMonitoringRole = 'ops_owner';
    const rawBody = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = this.now().toISOString();
    const nonce = this.nonce();
    const signature = signLegacyMonitoringRequest({
      secret: this.secret,
      method,
      path,
      timestamp,
      nonce,
      rawBody,
      userId: id,
      role,
      principal: namespaced
    });
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      ...(payload === undefined ? {} : { body: rawBody }),
      ...(options.signal ? { signal: options.signal } : {}),
      headers: {
        accept: 'application/json',
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        'X-Ops-Internal-Timestamp': timestamp,
        'X-Ops-Internal-Nonce': nonce,
        'X-Ops-Internal-Signature': signature,
        'X-Ops-Principal': namespaced,
        'X-Ops-Principal-Id': id,
        'X-Ops-Principal-Role': role
      }
    });
    if (!response.ok && !acceptedErrorStatuses.includes(response.status))
      throw new Error('LEGACY_MONITORING_UNAVAILABLE');
    if (response.status === 204) return undefined;
    return response.json();
  }
}
