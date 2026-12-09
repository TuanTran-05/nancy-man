import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import {
  BoundedNonceReplayCache,
  legacyMonitoringSignatureVersion,
  parseMonitoringPrincipal,
  verifyLegacyMonitoringRequest,
  type LegacyMonitoringRole
} from '../../../../../packages/contracts/src/legacyMonitoringProtocol.js';
import type { OpsStore } from '../storage/store.js';
import { createOpsZaloLinkCode, hashZaloLinkCode } from '../security/zaloLink.js';
import type { OpsZaloRouteDependencies } from './zaloRoutes.js';
import { publicOverview } from './monitorRoutes.js';

type InternalRequest = Request & { rawBody?: string };
type InternalPrincipal = {
  userId: string;
  role: LegacyMonitoringRole;
  version: 1 | 2;
  /** Namespace of a v2 principal (`ops_user` for v1 callers). */
  ns: 'platform_staff' | 'ops_user';
  /**
   * Account key stored in SQLite audit/ack/zalo rows: the plain id for man (v1) and ops_user
   * callers, `platform_staff:<authUid>` for a Platform staff principal.
   */
  accountKey: string;
};

const roleSchema = z.enum(['ops_viewer', 'ops_maintainer', 'ops_owner']);
const principalMappingSchema = z
  .object({
    legacyPrincipalId: z.string().min(1).max(128),
    platformAuthUid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
  })
  .strict();
const ackSchema = z
  .object({ incidentId: z.string().min(1).max(128), note: z.string().min(1).max(500) })
  .strict();

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
}

function isPrintableAscii(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function loopback(request: Request): boolean {
  const address = request.socket.remoteAddress;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function requestPath(request: Request): string {
  const queryIndex = request.originalUrl.indexOf('?');
  return queryIndex < 0 ? request.path : `${request.path}${request.originalUrl.slice(queryIndex)}`;
}

function verificationCode(value: string): number {
  if (value === 'BODY_TOO_LARGE') return 413;
  if (value === 'PATH_NOT_ALLOWED') return 404;
  return 401;
}

export function attachInternalCanonicalRoutes(
  router: Router,
  input: {
    store: OpsStore;
    secret: string;
    nonceCapacity?: number;
    now?: () => Date;
    zalo?: OpsZaloRouteDependencies;
  }
): void {
  const nonceStore = new BoundedNonceReplayCache(input.nonceCapacity ?? 4_096);
  const now = input.now ?? (() => new Date());

  async function authenticate(
    request: InternalRequest,
    response: Response
  ): Promise<InternalPrincipal | null> {
    noStore(response);
    if (!loopback(request)) {
      response.status(403).json({ code: 'LOOPBACK_REQUIRED' });
      return null;
    }
    const signatureHeader = request.get('X-Ops-Internal-Signature') ?? '';
    const version = legacyMonitoringSignatureVersion(signatureHeader);
    // v1 ignores X-Ops-Principal entirely (it is not covered by a v1 signature).
    const principalHeader = version === 2 ? (request.get('X-Ops-Principal') ?? '') : undefined;
    const namespaced =
      principalHeader === undefined ? null : parseMonitoringPrincipal(principalHeader);
    const userId = request.get('X-Ops-Principal-Id') ?? '';
    const role = roleSchema.safeParse(request.get('X-Ops-Principal-Role'));
    const timestamp = request.get('X-Ops-Internal-Timestamp') ?? '';
    const nonce = request.get('X-Ops-Internal-Nonce') ?? '';
    const signature = request.get('X-Ops-Internal-Signature') ?? '';
    const rawBody = request.rawBody ?? '';
    if (
      !/^[A-Za-z0-9_-]{1,128}$/u.test(userId) ||
      !role.success ||
      version === null ||
      (version === 2 && (!namespaced || namespaced.id !== userId))
    ) {
      response.status(401).json({ code: 'INVALID_INTERNAL_AUTHENTICATION' });
      return null;
    }
    const result = await verifyLegacyMonitoringRequest({
      secret: input.secret,
      method: request.method,
      path: requestPath(request),
      timestamp,
      nonce,
      signature,
      rawBody,
      userId,
      role: role.data,
      ...(version === 2 ? { principal: principalHeader } : {}),
      nonceStore,
      now: now()
    });
    if (!result.ok) {
      response.status(verificationCode(result.code)).json({ code: result.code });
      return null;
    }
    // Counted only after the signature (and nonce) verified, so unauthenticated traffic cannot
    // move the v1-vs-v2 evidence OM-54 relies on.
    const at = now();
    try {
      input.store.recordInternalProtocolCall({
        day: at.toISOString().slice(0, 10),
        route: request.path,
        version
      });
    } catch (error) {
      captureOpsException(error, { code: 'UNHANDLED_OPS_EXCEPTION', source: 'api', status: 500 });
    }
    return {
      userId,
      role: role.data,
      version,
      ns: version === 2 && namespaced?.ns === 'platform_staff' ? 'platform_staff' : 'ops_user',
      accountKey:
        version === 2 && namespaced?.ns === 'platform_staff'
          ? `platform_staff:${namespaced.id}`
          : userId
    };
  }

  router.get('/internal/v1/monitoring/overview', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    response.json(publicOverview(input.store.readDashboardOverview()));
  });

  // OM-19b: read by `edutrack-ops freeze wait-drain` (state is read fresh at call time).
  router.get('/internal/v1/monitoring/freeze-drain', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    response.json(
      input.zalo?.freeze
        ? await input.zalo.freeze.drainSnapshot()
        : { state: 'unknown', since: null, inflight: 0 }
    );
  });

  router.get('/internal/v1/monitoring/infrastructure/history', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    const range = z.enum(['1h', '24h', '7d', '30d']).safeParse(request.query.range);
    if (!range.success) {
      response.status(400).json({ code: 'INVALID_RANGE' });
      return;
    }
    const ranges = {
      '1h': { milliseconds: 60 * 60_000, resolutionSeconds: 60 as const },
      '24h': { milliseconds: 24 * 60 * 60_000, resolutionSeconds: 300 as const },
      '7d': { milliseconds: 7 * 24 * 60 * 60_000, resolutionSeconds: 1800 as const },
      '30d': { milliseconds: 30 * 24 * 60 * 60_000, resolutionSeconds: 7200 as const }
    };
    const selected = ranges[range.data];
    const to = now();
    const points = input.store.readInfrastructureHistory({
      from: new Date(to.getTime() - selected.milliseconds).toISOString(),
      to: to.toISOString(),
      resolutionSeconds: selected.resolutionSeconds,
      limit: 720
    });
    response.json({
      range: range.data,
      resolutionSeconds: selected.resolutionSeconds,
      collectedAt: to.toISOString(),
      points
    });
  });

  router.post('/internal/v1/monitoring/incidents/ack', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    const parsed = ackSchema.safeParse(request.body);
    if (!parsed.success || !isPrintableAscii(parsed.data?.incidentId ?? '')) {
      response.status(400).json({ code: 'INVALID_ACK_REQUEST' });
      return;
    }
    try {
      response.json(
        input.store.acknowledgeIncident(parsed.data.incidentId, {
          accountId: principal.accountKey,
          note: parsed.data.note,
          now: now().toISOString()
        })
      );
    } catch (error) {
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method
      });
      response.status(404).json({ code: 'INCIDENT_NOT_FOUND' });
    }
  });

  // v2 only (v1 callers get 404 from the path allowlist). OM-54 step 0 reads this to prove v1 = 0.
  router.get('/internal/v1/monitoring/protocol-stats', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    response.json({ rows: input.store.readInternalProtocolCalls() });
  });

  if (!input.zalo) return;
  const zalo = input.zalo;
  router.get('/internal/v1/monitoring/zalo/link', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    const status = zalo.store.getZaloLinkStatus(principal.accountKey);
    response.json(status ? { linked: true, ...status } : { linked: false });
  });
  router.post('/internal/v1/monitoring/zalo/link-code', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + zalo.config.linkTtlSeconds * 1_000);
    const code = createOpsZaloLinkCode();
    zalo.store.createZaloLinkCode({
      codeHash: hashZaloLinkCode(code, zalo.config.linkCodePepper),
      principalId: principal.accountKey,
      expiresAt: expiresAt.toISOString(),
      createdAt: createdAt.toISOString()
    });
    zalo.store.recordAuditEvent({
      actorId: principal.accountKey,
      action: 'zalo_link_code_created',
      target: principal.accountKey,
      details: { expiresAt: expiresAt.toISOString() },
      occurredAt: createdAt.toISOString()
    });
    response
      .status(201)
      .json({ code, expiresAt: expiresAt.toISOString(), command: `/link ${code}` });
  });
  // v2 only (allowlist). Approved legacy -> Platform staff pairing used by the in-place link handoff
  // (OM-17). Only ops_user principals (the CLI) may write it; a Platform staff session may not pair itself.
  router.post('/internal/v1/monitoring/zalo/principal-mapping', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    if (principal.version !== 2 || principal.ns !== 'ops_user' || principal.role !== 'ops_owner') {
      response.status(403).json({ code: 'PRINCIPAL_NOT_ALLOWED' });
      return;
    }
    const parsed = principalMappingSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ code: 'INVALID_PRINCIPAL_MAPPING' });
      return;
    }
    const at = now().toISOString();
    const result = zalo.store.upsertPrincipalMapping({
      legacyPrincipalId: parsed.data.legacyPrincipalId,
      platformAuthUid: parsed.data.platformAuthUid,
      approvedBy: `ops_user:${principal.userId}`,
      approvedAt: at
    });
    if (result.outcome === 'conflict') {
      response.status(409).json({ outcome: 'conflict' });
      return;
    }
    if (result.outcome === 'created') {
      zalo.store.recordAuditEvent({
        actorId: principal.accountKey,
        action: 'zalo_principal_mapping_created',
        target: parsed.data.legacyPrincipalId,
        details: { platformAuthUid: parsed.data.platformAuthUid },
        occurredAt: at
      });
    }
    response.status(result.outcome === 'created' ? 201 : 200).json({ outcome: result.outcome });
  });
  router.post('/internal/v1/monitoring/zalo/unlink', async (request, response) => {
    const principal = await authenticate(request as InternalRequest, response);
    if (!principal) return;
    const at = now().toISOString();
    zalo.store.disableZaloLink(principal.accountKey, at);
    zalo.store.recordAuditEvent({
      actorId: principal.accountKey,
      action: 'zalo_link_disabled',
      target: principal.accountKey,
      details: {},
      occurredAt: at
    });
    response.status(204).end();
  });
}
