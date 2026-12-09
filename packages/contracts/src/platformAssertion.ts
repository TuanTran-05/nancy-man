// Platform -> Ops broker assertion v1 (ops-merge c10 §E).
// This file is kept byte-identical in both repositories; it must only depend on node:crypto.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const PLATFORM_ASSERTION_MAX_SKEW_MS = 60_000;
export const PLATFORM_ASSERTION_DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export type PlatformAssertionInput = {
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonce: string;
  body: Buffer;
  kid: string;
  sub: string;
  sid: string;
  role: 'admin';
};

export type PlatformAssertionVerification =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'EXPIRED_TIMESTAMP'
        | 'INVALID_SIGNATURE'
        | 'REPLAYED_NONCE'
        | 'UNKNOWN_KID'
        | 'BODY_TOO_LARGE'
        | 'INVALID_FIELD';
    };

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,255}$/u;
const SIGNATURE_PATTERN = /^v1=([a-f0-9]{64})$/iu;
const METHOD_PATTERN = /^[A-Za-z]{1,16}$/u;

// Header-safe, newline-free, bounded: these values are joined with '\n' in the canonical string.
function isSafeToken(value: unknown, max = 255): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    /^[\x21-\x7e]+$/u.test(value)
  );
}

// Request target: starts with '/', no whitespace or control characters (non-ASCII is allowed and signed verbatim).
function isSafePath(value: string): boolean {
  if (!value.startsWith('/')) return false;
  for (let n = 0; n < value.length; n += 1) {
    const code = value.charCodeAt(n);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalPathWithQuery(pathWithQuery: string): string {
  const queryAt = pathWithQuery.indexOf('?');
  if (queryAt < 0) return pathWithQuery;
  const path = pathWithQuery.slice(0, queryAt);
  const query = pathWithQuery.slice(queryAt + 1);
  if (query === '') return path;
  const pairs = query.split('&').map((part) => {
    const eq = part.indexOf('=');
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawValue = eq < 0 ? '' : part.slice(eq + 1);
    return [decodeURIComponent(rawKey), decodeURIComponent(rawValue)] as const;
  });
  pairs.sort((x, y) => compareCodePoints(x[0], y[0]) || compareCodePoints(x[1], y[1]));
  return `${path}?${pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`;
}

export function canonicalPlatformAssertion(i: PlatformAssertionInput): string {
  return [
    'ops-assert-v1',
    i.method.toUpperCase(),
    canonicalPathWithQuery(i.pathWithQuery),
    i.timestamp,
    i.nonce,
    createHash('sha256').update(i.body).digest('hex'),
    'ops-broker',
    i.kid,
    i.sub,
    i.sid,
    i.role
  ].join('\n');
}

export function signPlatformAssertion(i: PlatformAssertionInput & { secret: string }): string {
  return `v1=${createHmac('sha256', i.secret).update(canonicalPlatformAssertion(i), 'utf8').digest('hex')}`;
}

function fieldsValid(i: PlatformAssertionInput): boolean {
  if (i.role !== 'admin') return false;
  if (typeof i.method !== 'string' || !METHOD_PATTERN.test(i.method)) return false;
  if (typeof i.pathWithQuery !== 'string' || !isSafePath(i.pathWithQuery)) return false;
  if (typeof i.nonce !== 'string' || !NONCE_PATTERN.test(i.nonce)) return false;
  if (!isSafeToken(i.kid) || !isSafeToken(i.sub) || !isSafeToken(i.sid)) return false;
  if (typeof i.timestamp !== 'string' || !Number.isFinite(Date.parse(i.timestamp))) return false;
  if (!Buffer.isBuffer(i.body)) return false;
  try {
    canonicalPathWithQuery(i.pathWithQuery);
  } catch {
    return false;
  }
  return true;
}

export async function verifyPlatformAssertion(
  i: PlatformAssertionInput & {
    signature: string;
    secrets: Record<string, string>;
    consumeNonce: (nonce: string, expiresAt: Date) => Promise<boolean>;
    now?: Date;
    maxBodyBytes?: number;
  }
): Promise<PlatformAssertionVerification> {
  if (!fieldsValid(i)) return { ok: false, code: 'INVALID_FIELD' };
  if (i.body.length > (i.maxBodyBytes ?? PLATFORM_ASSERTION_DEFAULT_MAX_BODY_BYTES)) {
    return { ok: false, code: 'BODY_TOO_LARGE' };
  }
  const secret = Object.prototype.hasOwnProperty.call(i.secrets, i.kid)
    ? i.secrets[i.kid]
    : undefined;
  if (!secret) return { ok: false, code: 'UNKNOWN_KID' };
  const now = i.now ?? new Date();
  const issuedAt = Date.parse(i.timestamp);
  if (Math.abs(now.getTime() - issuedAt) > PLATFORM_ASSERTION_MAX_SKEW_MS) {
    return { ok: false, code: 'EXPIRED_TIMESTAMP' };
  }
  const supplied =
    typeof i.signature === 'string' ? SIGNATURE_PATTERN.exec(i.signature)?.[1] : undefined;
  if (!supplied) return { ok: false, code: 'INVALID_SIGNATURE' };
  const expected = Buffer.from(signPlatformAssertion({ ...i, secret }), 'utf8');
  const actual = Buffer.from(`v1=${supplied.toLowerCase()}`, 'utf8');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, code: 'INVALID_SIGNATURE' };
  }
  // Nonce lives until the latest moment its timestamp could still pass the skew check.
  const accepted = await i.consumeNonce(
    i.nonce,
    new Date(issuedAt + PLATFORM_ASSERTION_MAX_SKEW_MS)
  );
  return accepted ? { ok: true } : { ok: false, code: 'REPLAYED_NONCE' };
}
