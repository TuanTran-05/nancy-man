import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

import express, {
  type ErrorRequestHandler,
  type Request,
  type Response,
  type Router
} from 'express';
import { z } from 'zod';

import type { GrantCapability, GrantSubject, StaffOpsContext } from '../../../../../packages/contracts/src/platformOpsGrants.js';
import type { WriteAdmission } from '../../runtime/freezeGate.js';
import type { PlatformGrantService, StepUpRequest } from './platformGrantService.js';
import { PlatformGrantError, toStaffOpsContext } from './platformGrantService.js';
import { sessionRefFor, type ReadSystemGate, type StaffCookieVerification } from '../../broker/platformAuthorizer.js';

const STAFF_ORIGIN = 'https://vps.thienuy.edu.vn';
const STAFF_COOKIE_NAME = 'edutrack_session';
const ESP_COOKIE_NAME = 'esp_session';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DIGEST_RE = /^[0-9a-f]{64}$/u;

const grantSubjectSchema = z.object({
  capability: z.enum([
    'variables_reveal',
    'variables_apply',
    'database_pii',
    'sql_read_preview',
    'sql_write'
  ]),
  targetKey: z.string().min(1).max(256),
  subjectDigest: z.string().regex(DIGEST_RE)
}).strict();

const stepUpSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('begin'), subject: grantSubjectSchema }).strict(),
  z.object({
    phase: z.literal('verify'),
    challengeId: z.string().regex(UUID_RE),
    code: z.string().regex(/^\d{6}$/u)
  }).strict()
]);
const rotateSchema = z.object({ code: z.string().regex(/^\d{6}$/u) }).strict();

type RawHeader = { present: boolean; duplicate: boolean; value?: string };
type RequestLocals = { requestId: string };

export type PlatformTotpRouteDependencies = {
  verifyStaffCookie: (tokenHash: string) => Promise<StaffCookieVerification | null>;
  readSystemGate: ReadSystemGate;
  flags: { read(): Promise<Record<string, boolean>> };
  grants: Pick<PlatformGrantService, 'status' | 'issuePlatformGrant' | 'requestRotate'>;
  /** Missing admission keeps POST routes closed; tests must provide an explicit fixture admission. */
  admission?: WriteAdmission;
  now?: () => Date;
};

function locals(response: Response): RequestLocals {
  return response.locals as RequestLocals;
}

function rawHeader(request: Request, name: string): RawHeader {
  const matches: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name.toLowerCase()) {
      matches.push(request.rawHeaders[index + 1] ?? '');
    }
  }
  if (matches.length > 1) return { present: true, duplicate: true };
  if (matches.length === 1) return { present: true, duplicate: false, value: matches[0] ?? '' };
  const value = request.get(name);
  return value === undefined
    ? { present: false, duplicate: false }
    : { present: true, duplicate: false, value };
}

function staffCookieToken(request: Request): string | null {
  if (rawHeader(request, 'authorization').present) return null;
  const cookieHeader = rawHeader(request, 'cookie');
  if (!cookieHeader.present || cookieHeader.duplicate || typeof cookieHeader.value !== 'string') return null;
  const staffValues: string[] = [];
  let sawEsp = false;
  for (const part of cookieHeader.value.split(';')) {
    const segment = part.trim();
    if (!segment) continue;
    const separator = segment.indexOf('=');
    if (separator <= 0) continue;
    const name = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (name === ESP_COOKIE_NAME) sawEsp = true;
    if (name === STAFF_COOKIE_NAME) staffValues.push(value);
  }
  if (sawEsp || staffValues.length !== 1 || !staffValues[0]) return null;
  try {
    const token = decodeURIComponent(staffValues[0]);
    let hasControlCharacter = false;
    for (const character of token) {
      const code = character.charCodeAt(0);
      if (code <= 0x1f || code === 0x7f) {
        hasControlCharacter = true;
        break;
      }
    }
    if (!token || token.length > 1024 || hasControlCharacter) return null;
    return token;
  } catch {
    return null;
  }
}

function clientIp(request: Request): string {
  const remote = request.socket.remoteAddress ?? request.ip ?? 'unknown';
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote.startsWith('::ffff:127.');
  const forwarded = request.get('x-real-ip')?.trim();
  return loopback && forwarded && isIP(forwarded) ? forwarded : remote;
}

function sendError(response: Response, status: number, code: string): void {
  response.status(status).json({ code, safeMessage: code, requestId: locals(response).requestId });
}

function errorCode(error: unknown): string {
  if (error instanceof PlatformGrantError) return error.code;
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    if (error.code === 'GLOBAL_WRITE_FREEZE' || error.code === 'WRITE_ADMISSION_UNAVAILABLE') return error.code;
  }
  return 'STEP_UP_UNAVAILABLE';
}

function errorStatus(code: string): number {
  if (code === 'TOTP_REPLAYED') return 409;
  if (code === 'RATE_LIMITED') return 429;
  if (code === 'TOTP_INVALID' || code === 'TOTP_NOT_ENROLLED' || code === 'CHALLENGE_REQUIRED') return 403;
  if (code === 'CHALLENGE_EXPIRED') return 410;
  if (code === 'INVALID_REQUEST') return 400;
  if (code === 'GLOBAL_WRITE_FREEZE' || code === 'WRITE_ADMISSION_UNAVAILABLE') return 503;
  return 503;
}

function requestId(response: Response): string {
  return locals(response).requestId;
}

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store, private');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('Vary', 'Cookie');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
}

function fetchSiteAllowed(request: Request, mutation: boolean): boolean {
  const site = rawHeader(request, 'sec-fetch-site');
  if (site.duplicate) return false;
  if (mutation) {
    const origin = rawHeader(request, 'origin');
    return !origin.duplicate && origin.value === STAFF_ORIGIN && site.value === 'same-origin';
  }
  return !site.present || site.value === 'same-origin';
}

function jsonContentType(request: Request): boolean {
  const contentType = rawHeader(request, 'content-type');
  if (contentType.duplicate || typeof contentType.value !== 'string') return false;
  return contentType.value.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

function parseJson(request: Request): unknown | null {
  if (!Buffer.isBuffer(request.body)) return null;
  try {
    return JSON.parse(request.body.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function makeContext(
  verification: StaffCookieVerification,
  gate: Awaited<ReturnType<ReadSystemGate>>,
  id: string
): StaffOpsContext {
  return toStaffOpsContext({
    principal: {
      ref: {
        kind: 'platform_staff',
        authUid: verification.authUid,
        sessionRef: sessionRefFor(verification.sid)
      },
      sid: verification.sid,
      deadline: verification.deadline
    },
    gate,
    requestId: id
  });
}

function mutationAdmission<T>(
  admission: WriteAdmission | undefined,
  work: () => Promise<T>
): Promise<T> {
  if (!admission) throw Object.assign(new Error('WRITE_ADMISSION_UNAVAILABLE'), { code: 'WRITE_ADMISSION_UNAVAILABLE' });
  return admission({
    kind: 'workflow',
    owner: 'ops-platform-totp',
    holdUntil: 'work',
    work: async () => work()
  });
}

export function createPlatformTotpRouter(input: PlatformTotpRouteDependencies): Router {
  const router = express.Router();
  const now = input.now ?? (() => new Date());

  router.use((request, response, next) => {
    const id = randomUUID();
    response.locals.requestId = id;
    response.setHeader('X-Request-Id', id);
    noStore(response);
    next();
  });
  router.use(express.raw({ type: () => true, limit: 65_536 }));

  async function authenticate(request: Request, response: Response, mutation: boolean): Promise<StaffOpsContext | null> {
    if (!fetchSiteAllowed(request, mutation)) {
      sendError(response, 403, mutation ? 'ORIGIN_DENIED' : 'FETCH_SITE_DENIED');
      return null;
    }
    const token = staffCookieToken(request);
    if (!token) {
      sendError(response, 401, 'SESSION_INACTIVE');
      return null;
    }
    let verification: StaffCookieVerification | null;
    try {
      verification = await input.verifyStaffCookie(createHash('sha256').update(token, 'utf8').digest('hex'));
    } catch {
      sendError(response, 503, 'SESSION_CHECK_UNAVAILABLE');
      return null;
    }
    if (!verification || !verification.active || verification.deadline.getTime() <= now().getTime()) {
      sendError(response, 401, 'SESSION_INACTIVE');
      return null;
    }
    if (!verification.isAdmin) {
      sendError(response, 403, 'NOT_ADMIN');
      return null;
    }
    if (verification.mustChangePassword) {
      sendError(response, 403, 'PASSWORD_CHANGE_REQUIRED');
      return null;
    }
    let gate: Awaited<ReturnType<ReadSystemGate>>;
    try {
      gate = await input.readSystemGate(verification.sid);
    } catch {
      sendError(response, 503, 'SESSION_CHECK_UNAVAILABLE');
      return null;
    }
    if (gate.maintenance_on && !gate.session_pass_valid) {
      sendError(response, 403, 'MAINTENANCE_PASS_REQUIRED');
      return null;
    }
    if (mutation && gate.freeze) {
      sendError(response, 503, 'GLOBAL_WRITE_FREEZE');
      return null;
    }
    try {
      return makeContext(verification, gate, requestId(response));
    } catch {
      sendError(response, 503, 'SESSION_CHECK_UNAVAILABLE');
      return null;
    }
  }

  async function featureEnabled(response: Response): Promise<boolean> {
    try {
      const flags = await input.flags.read();
      if (flags.totp === true) return true;
    } catch {
      sendError(response, 503, 'FEATURE_STATE_UNAVAILABLE');
      return false;
    }
    sendError(response, 503, 'FEATURE_DISABLED');
    return false;
  }

  async function runStepUp(request: Request, response: Response): Promise<void> {
    if (!fetchSiteAllowed(request, true)) {
      sendError(response, 403, 'ORIGIN_DENIED');
      return;
    }
    if (!jsonContentType(request)) {
      sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE');
      return;
    }
    const context = await authenticate(request, response, true);
    if (!context) return;
    if (!(await featureEnabled(response))) return;
    const parsed = stepUpSchema.safeParse(parseJson(request));
    if (!parsed.success) {
      sendError(response, 400, 'INVALID_REQUEST');
      return;
    }
    try {
      const result = await mutationAdmission(input.admission, () =>
        input.grants.issuePlatformGrant(context, parsed.data as StepUpRequest, { clientIp: clientIp(request) })
      );
      response.status(200).json(result);
    } catch (error) {
      const code = errorCode(error);
      sendError(response, errorStatus(code), code);
    }
  }

  async function status(request: Request, response: Response): Promise<void> {
    const context = await authenticate(request, response, false);
    if (!context) return;
    if (!(await featureEnabled(response))) return;
    try {
      response.status(200).json(await input.grants.status(context));
    } catch {
      sendError(response, 503, 'TOTP_STATUS_UNAVAILABLE');
    }
  }

  async function rotate(request: Request, response: Response): Promise<void> {
    if (!fetchSiteAllowed(request, true)) {
      sendError(response, 403, 'ORIGIN_DENIED');
      return;
    }
    if (!jsonContentType(request)) {
      sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE');
      return;
    }
    const context = await authenticate(request, response, true);
    if (!context) return;
    if (!(await featureEnabled(response))) return;
    const parsed = rotateSchema.safeParse(parseJson(request));
    if (!parsed.success) {
      sendError(response, 400, 'INVALID_REQUEST');
      return;
    }
    try {
      const result = await mutationAdmission(input.admission, () =>
        input.grants.requestRotate(context, parsed.data.code, { clientIp: clientIp(request) })
      );
      response.status(200).json(result);
    } catch (error) {
      const code = errorCode(error);
      sendError(response, errorStatus(code), code);
    }
  }

  const knownPaths = new Set(['/totp/status', '/step-up', '/totp/rotate']);
  router.use(async (request, response) => {
    const path = request.path;
    const method = request.method.toUpperCase();
    if (method === 'GET' && path === '/totp/status') {
      await status(request, response);
      return;
    }
    if (method === 'POST' && path === '/step-up') {
      await runStepUp(request, response);
      return;
    }
    if (method === 'POST' && path === '/totp/rotate') {
      await rotate(request, response);
      return;
    }
    if (knownPaths.has(path)) {
      response.setHeader('Allow', path === '/totp/status' ? 'GET' : 'POST');
      sendError(response, 405, 'METHOD_NOT_ALLOWED');
      return;
    }
    sendError(response, 404, 'NOT_FOUND');
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const type = error && typeof error === 'object' && 'type' in error
      ? (error as { type?: unknown }).type
      : undefined;
    if (type === 'entity.too.large') {
      sendError(response, 413, 'REQUEST_TOO_LARGE');
      return;
    }
    sendError(response, 400, 'INVALID_REQUEST');
  };
  router.use(errorHandler);
  return router;
}

export type PlatformGrantSubject = GrantSubject;
export type PlatformGrantCapability = GrantCapability;
