import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_INTERNAL_MONITORING_BODY_BYTES = 64 * 1024;
export const INTERNAL_MONITORING_PATHS = new Set([
  '/internal/v1/monitoring/overview',
  '/internal/v1/monitoring/infrastructure/history',
  '/internal/v1/monitoring/incidents/ack',
  '/internal/v1/monitoring/zalo/link',
  '/internal/v1/monitoring/zalo/link-code',
  '/internal/v1/monitoring/zalo/unlink',
  '/internal/v1/monitoring/freeze-drain'
]);

// Protocol v2 only: monitoring routes that exist for the Platform console (OM-12d/17/19b). v1 (man)
// callers can never reach them.
export const INTERNAL_MONITORING_V2_ONLY_PATHS = new Set([
  '/internal/v1/monitoring/freeze-drain',
  '/internal/v1/monitoring/zalo/principal-mapping',
  '/internal/v1/monitoring/protocol-stats'
]);

export type MonitoringPrincipalNamespace = 'platform_staff' | 'ops_user';
export type MonitoringPrincipalString = `${MonitoringPrincipalNamespace}:${string}`;

const PRINCIPAL_PATTERN = /^(platform_staff|ops_user):([A-Za-z0-9_-]{1,128})$/u;

/** `platform_staff:<authUid>` | `ops_user:<uuid>`; the id is 1..128 of [A-Za-z0-9_-]. */
export function parseMonitoringPrincipal(
  value: string
): { ns: MonitoringPrincipalNamespace; id: string } | null {
  const match = PRINCIPAL_PATTERN.exec(value);
  return match ? { ns: match[1] as MonitoringPrincipalNamespace, id: match[2]! } : null;
}

/** 1 for a `v1=` signature, 2 for `v2=`, null otherwise. */
export function legacyMonitoringSignatureVersion(signature: string): 1 | 2 | null {
  if (/^v1=/iu.test(signature)) return 1;
  if (/^v2=/iu.test(signature)) return 2;
  return null;
}

export type LegacyMonitoringRole = 'ops_viewer' | 'ops_maintainer' | 'ops_owner';
export type LegacyMonitoringRequest = {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  rawBody: string;
  userId: string;
  role: LegacyMonitoringRole;
  /** Present => protocol v2 (namespaced principal covered by the signature). */
  principal?: string;
};
export type LegacyMonitoringVerification =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'EXPIRED_TIMESTAMP'
        | 'INVALID_SIGNATURE'
        | 'REPLAYED_NONCE'
        | 'PATH_NOT_ALLOWED'
        | 'BODY_TOO_LARGE';
    };

function canonicalRequest(input: LegacyMonitoringRequest, version: 1 | 2): string {
  const bodyHash = createHash('sha256').update(input.rawBody, 'utf8').digest('hex');
  const lines = [
    `v${version}`,
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.nonce,
    bodyHash,
    input.userId,
    input.role
  ];
  if (version === 2) lines.push(input.principal ?? '');
  return lines.join('\n');
}

export function signLegacyMonitoringRequest(
  input: LegacyMonitoringRequest & { secret: string }
): string {
  const version = input.principal === undefined ? 1 : 2;
  return `v${version}=${createHmac('sha256', input.secret)
    .update(canonicalRequest(input, version), 'utf8')
    .digest('hex')}`;
}

export class BoundedNonceReplayCache {
  private readonly expiries = new Map<string, number>();

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new Error('Invalid nonce cache capacity');
  }

  async consume(nonce: string, expiresAt: Date, now: Date): Promise<boolean> {
    for (const [stored, expiry] of this.expiries) {
      if (expiry <= now.getTime()) this.expiries.delete(stored);
    }
    if (this.expiries.has(nonce) || this.expiries.size >= this.capacity) return false;
    this.expiries.set(nonce, expiresAt.getTime());
    return true;
  }
}

export async function verifyLegacyMonitoringRequest(
  input: LegacyMonitoringRequest & {
    secret: string;
    signature: string;
    nonceStore: BoundedNonceReplayCache;
    now?: Date;
  }
): Promise<LegacyMonitoringVerification> {
  const now = input.now ?? new Date();
  // The signature prefix selects the protocol version. A v2 signature is only valid over the v2
  // canonical form (which covers the principal), so a v2 request can never be downgraded to v1.
  const version = legacyMonitoringSignatureVersion(input.signature);
  const route = input.path.split('?', 1)[0] ?? '';
  const pathAllowed =
    INTERNAL_MONITORING_PATHS.has(route) ||
    (version === 2 && INTERNAL_MONITORING_V2_ONLY_PATHS.has(route));
  if (!pathAllowed) {
    return { ok: false, code: 'PATH_NOT_ALLOWED' };
  }
  if (Buffer.byteLength(input.rawBody, 'utf8') > MAX_INTERNAL_MONITORING_BODY_BYTES) {
    return { ok: false, code: 'BODY_TOO_LARGE' };
  }
  const timestamp = Date.parse(input.timestamp);
  if (!Number.isFinite(timestamp) || Math.abs(now.getTime() - timestamp) > 30_000) {
    return { ok: false, code: 'EXPIRED_TIMESTAMP' };
  }
  if (!/^[A-Za-z0-9_-]{16,255}$/u.test(input.nonce) || !input.userId || !input.secret) {
    return { ok: false, code: 'INVALID_SIGNATURE' };
  }
  const supplied = /^v[12]=([a-f0-9]{64})$/iu.exec(input.signature)?.[1];
  if (!supplied || version === null) return { ok: false, code: 'INVALID_SIGNATURE' };
  if (version === 2) {
    const principal =
      input.principal === undefined ? null : parseMonitoringPrincipal(input.principal);
    if (!principal || principal.id !== input.userId)
      return { ok: false, code: 'INVALID_SIGNATURE' };
  }
  const expected = Buffer.from(
    `v${version}=${createHmac('sha256', input.secret)
      .update(canonicalRequest(input, version), 'utf8')
      .digest('hex')}`,
    'utf8'
  );
  const actual = Buffer.from(`v${version}=${supplied}`, 'utf8');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, code: 'INVALID_SIGNATURE' };
  }
  const accepted = await input.nonceStore.consume(input.nonce, new Date(timestamp + 30_000), now);
  return accepted ? { ok: true } : { ok: false, code: 'REPLAYED_NONCE' };
}
