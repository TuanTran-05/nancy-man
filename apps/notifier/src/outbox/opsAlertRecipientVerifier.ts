import { randomUUID } from 'node:crypto';
import { chmodSync, chownSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';

export type OpsAlertRecipientIdentity = Readonly<{
  principalNs: 'platform_staff';
  principalId: string;
  linkGeneration: number;
}>;

export type OpsAlertVerifierReasonCode =
  | 'VERIFIER_UNAVAILABLE'
  | 'RESPONSE_INVALID'
  | 'IDENTITY_INVALID'
  | 'LEGACY_LINK_IDENTITY'
  | 'LINK_SOURCE_UNAVAILABLE'
  | 'PLATFORM_VERIFIER_UNAVAILABLE'
  | 'RECIPIENT_DECRYPTION_UNAVAILABLE';

export type CurrentAdminRecipients =
  | { status: 'available'; recipients: OpsAlertRecipientIdentity[] }
  | { status: 'unavailable'; reasonCode: OpsAlertVerifierReasonCode };

export type RecipientAuthorization =
  | { status: 'allowed'; recipientReference: string }
  | { status: 'revoked' }
  | { status: 'unavailable'; reasonCode: OpsAlertVerifierReasonCode };

/** The notifier-side contract. It deliberately has no Ops account/RBAC operation. */
export interface OpsAlertRecipientVerifier {
  listCurrentAdminRecipients(): Promise<CurrentAdminRecipients>;
  authorizeForSend(identity: OpsAlertRecipientIdentity): Promise<RecipientAuthorization>;
}

const reasonCodes = new Set<OpsAlertVerifierReasonCode>([
  'VERIFIER_UNAVAILABLE',
  'RESPONSE_INVALID',
  'IDENTITY_INVALID',
  'LEGACY_LINK_IDENTITY',
  'LINK_SOURCE_UNAVAILABLE',
  'PLATFORM_VERIFIER_UNAVAILABLE',
  'RECIPIENT_DECRYPTION_UNAVAILABLE'
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

function isIdentity(value: unknown): value is OpsAlertRecipientIdentity {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).length === 3 &&
    value.principalNs === 'platform_staff' &&
    typeof value.principalId === 'string' &&
    value.principalId.length > 0 &&
    value.principalId === value.principalId.trim() &&
    value.principalId.length <= 256 &&
    !hasControlCharacter(value.principalId) &&
    Number.isSafeInteger(value.linkGeneration) &&
    Number(value.linkGeneration) > 0
  );
}

function reasonCode(value: unknown): OpsAlertVerifierReasonCode {
  return typeof value === 'string' && reasonCodes.has(value as OpsAlertVerifierReasonCode)
    ? (value as OpsAlertVerifierReasonCode)
    : 'RESPONSE_INVALID';
}

function parseListResponse(value: unknown, id: string): CurrentAdminRecipients {
  if (!isRecord(value) || value.version !== 1 || value.id !== id) {
    return { status: 'unavailable', reasonCode: 'RESPONSE_INVALID' };
  }
  if (value.status === 'unavailable') {
    return { status: 'unavailable', reasonCode: reasonCode(value.reasonCode) };
  }
  if (value.status !== 'available' || !Array.isArray(value.recipients)) {
    return { status: 'unavailable', reasonCode: 'RESPONSE_INVALID' };
  }
  const recipients: OpsAlertRecipientIdentity[] = [];
  for (const recipient of value.recipients) {
    if (!isIdentity(recipient)) return { status: 'unavailable', reasonCode: 'RESPONSE_INVALID' };
    recipients.push(recipient);
  }
  return { status: 'available', recipients };
}

function parseAuthorizationResponse(value: unknown, id: string): RecipientAuthorization {
  if (!isRecord(value) || value.version !== 1 || value.id !== id) {
    return { status: 'unavailable', reasonCode: 'RESPONSE_INVALID' };
  }
  if (value.status === 'revoked') return { status: 'revoked' };
  if (value.status === 'unavailable') {
    return { status: 'unavailable', reasonCode: reasonCode(value.reasonCode) };
  }
  if (
    value.status === 'allowed' &&
    typeof value.recipientReference === 'string' &&
    value.recipientReference.length > 0 &&
    value.recipientReference.length <= 512 &&
    !hasControlCharacter(value.recipientReference)
  ) {
    return { status: 'allowed', recipientReference: value.recipientReference };
  }
  return { status: 'unavailable', reasonCode: 'RESPONSE_INVALID' };
}

async function requestUnixSocket(input: {
  socketPath: string;
  timeoutMs: number;
  request: Record<string, unknown>;
}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(input.socketPath);
    let settled = false;
    let response = '';
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timeout = setTimeout(() => finish(new Error('VERIFIER_UNAVAILABLE')), input.timeoutMs);
    socket.once('error', (error) => finish(error));
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('utf8');
      if (Buffer.byteLength(response, 'utf8') > 65_536) {
        finish(new Error('RESPONSE_INVALID'));
        return;
      }
      const newline = response.indexOf('\n');
      if (newline < 0) return;
      try {
        finish(undefined, JSON.parse(response.slice(0, newline)) as unknown);
      } catch {
        finish(new Error('RESPONSE_INVALID'));
      }
    });
    socket.once('connect', () => socket.write(`${JSON.stringify(input.request)}\n`));
    socket.once('close', () => {
      if (!settled) finish(new Error('VERIFIER_UNAVAILABLE'));
    });
  });
}

/** UDS-only notifier client. Every transport/protocol error becomes unavailable. */
export function createUnixSocketOpsAlertRecipientVerifier(input: {
  socketPath: string;
  timeoutMs?: number;
}): OpsAlertRecipientVerifier {
  const timeoutMs = input.timeoutMs ?? 2_000;
  return {
    async listCurrentAdminRecipients() {
      const id = randomUUID();
      let value: unknown;
      try {
        value = await requestUnixSocket({
          socketPath: input.socketPath,
          timeoutMs,
          request: { version: 1, id, operation: 'listCurrentAdminRecipients' }
        });
      } catch {
        return { status: 'unavailable', reasonCode: 'VERIFIER_UNAVAILABLE' };
      }
      return parseListResponse(value, id);
    },
    async authorizeForSend(identity) {
      if (!isIdentity(identity)) return { status: 'unavailable', reasonCode: 'IDENTITY_INVALID' };
      const id = randomUUID();
      let value: unknown;
      try {
        value = await requestUnixSocket({
          socketPath: input.socketPath,
          timeoutMs,
          request: { version: 1, id, operation: 'authorizeForSend', identity }
        });
      } catch {
        return { status: 'unavailable', reasonCode: 'VERIFIER_UNAVAILABLE' };
      }
      return parseAuthorizationResponse(value, id);
    }
  };
}

export type OpsAlertLinkRecord = {
  linkId: string;
  principalNs: string | null;
  principalId: string | null;
  linkGeneration: number | null;
  active: boolean;
  recipientCiphertext: string | null;
};

export type OpsAlertRecipientVerifierService = OpsAlertRecipientVerifier;

export class PlatformPrincipalUnmappedError extends Error {
  constructor() {
    super('PLATFORM_PRINCIPAL_UNMAPPED');
    this.name = 'PlatformPrincipalUnmappedError';
  }
}

export function createPostgresPlatformAdminVerifier(database: {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
}): {
  verifyAdmin: (authUid: string) => Promise<boolean>;
  assertReady: () => Promise<void>;
} {
  return {
    async verifyAdmin(authUid) {
      const { rows } = await database.query<{ active: boolean; is_admin: boolean }>(
        'SELECT active, is_admin FROM ops_bridge.verify_admin_for_alert($1::text)',
        [authUid]
      );
      const result = rows[0];
      if (!result) throw new PlatformPrincipalUnmappedError();
      if (typeof result.active !== 'boolean' || typeof result.is_admin !== 'boolean') {
        throw new Error('PLATFORM_VERIFIER_UNAVAILABLE');
      }
      return result.active && result.is_admin;
    },
    async assertReady() {
      const { rows } = await database.query<{ function_exists: boolean; can_execute: boolean }>(
        `SELECT to_regprocedure('ops_bridge.verify_admin_for_alert(text)') IS NOT NULL AS function_exists,
                has_function_privilege(current_user, 'ops_bridge.verify_admin_for_alert(text)', 'EXECUTE') AS can_execute`
      );
      if (rows[0]?.function_exists !== true || rows[0]?.can_execute !== true) {
        throw new Error('PLATFORM_VERIFIER_UNAVAILABLE');
      }
    }
  };
}

/** Service-side ports are intentionally link-only plus the Platform PM-C predicate. */
export function createOpsAlertRecipientVerifierService(input: {
  linkSource: {
    listActiveZaloLinks: () => Promise<OpsAlertLinkRecord[]>;
    findActiveZaloLink: (identity: OpsAlertRecipientIdentity) => Promise<OpsAlertLinkRecord | null>;
    quarantineLink: (linkId: string, reasonCode: OpsAlertVerifierReasonCode) => Promise<void>;
  };
  platformAdminVerifier: { verifyAdmin: (authUid: string) => Promise<boolean> };
  decryptRecipient: (ciphertext: string) => Promise<string | null>;
}): OpsAlertRecipientVerifierService {
  const validLinkIdentity = (link: OpsAlertLinkRecord): OpsAlertRecipientIdentity | undefined => {
    const candidate = {
      principalNs: link.principalNs,
      principalId: link.principalId,
      linkGeneration: link.linkGeneration
    };
    return isIdentity(candidate) ? candidate : undefined;
  };

  async function listCurrentAdminRecipients(): Promise<CurrentAdminRecipients> {
    let links: OpsAlertLinkRecord[];
    try {
      links = await input.linkSource.listActiveZaloLinks();
    } catch {
      return { status: 'unavailable', reasonCode: 'LINK_SOURCE_UNAVAILABLE' };
    }
    const recipients: OpsAlertRecipientIdentity[] = [];
    const seen = new Set<string>();
    for (const link of links) {
      if (!link.active) continue;
      const identity = validLinkIdentity(link);
      if (!identity || identity.principalNs !== 'platform_staff') {
        await input.linkSource
          .quarantineLink(link.linkId, 'LEGACY_LINK_IDENTITY')
          .catch(() => undefined);
        return { status: 'unavailable', reasonCode: 'LEGACY_LINK_IDENTITY' };
      }
      const key = identity.principalId;
      if (seen.has(key)) {
        await input.linkSource
          .quarantineLink(link.linkId, 'LEGACY_LINK_IDENTITY')
          .catch(() => undefined);
        return { status: 'unavailable', reasonCode: 'LEGACY_LINK_IDENTITY' };
      }
      seen.add(key);
      let isAdmin: boolean;
      try {
        isAdmin = await input.platformAdminVerifier.verifyAdmin(identity.principalId);
      } catch (error) {
        if (error instanceof PlatformPrincipalUnmappedError) {
          await input.linkSource
            .quarantineLink(link.linkId, 'LEGACY_LINK_IDENTITY')
            .catch(() => undefined);
          return { status: 'unavailable', reasonCode: 'LEGACY_LINK_IDENTITY' };
        }
        return { status: 'unavailable', reasonCode: 'PLATFORM_VERIFIER_UNAVAILABLE' };
      }
      if (isAdmin) recipients.push(identity);
    }
    return { status: 'available', recipients };
  }

  async function authorizeForSend(
    identity: OpsAlertRecipientIdentity
  ): Promise<RecipientAuthorization> {
    if (!isIdentity(identity)) return { status: 'unavailable', reasonCode: 'IDENTITY_INVALID' };
    let link: OpsAlertLinkRecord | null;
    try {
      link = await input.linkSource.findActiveZaloLink(identity);
    } catch {
      return { status: 'unavailable', reasonCode: 'LINK_SOURCE_UNAVAILABLE' };
    }
    if (!link || !link.active) return { status: 'revoked' };
    if (
      link.principalNs !== identity.principalNs ||
      link.principalId !== identity.principalId ||
      link.linkGeneration !== identity.linkGeneration
    ) {
      return { status: 'revoked' };
    }
    let isAdmin: boolean;
    try {
      isAdmin = await input.platformAdminVerifier.verifyAdmin(identity.principalId);
    } catch (error) {
      if (error instanceof PlatformPrincipalUnmappedError) {
        await input.linkSource
          .quarantineLink(link.linkId, 'LEGACY_LINK_IDENTITY')
          .catch(() => undefined);
        return { status: 'unavailable', reasonCode: 'LEGACY_LINK_IDENTITY' };
      }
      return { status: 'unavailable', reasonCode: 'PLATFORM_VERIFIER_UNAVAILABLE' };
    }
    if (!isAdmin) return { status: 'revoked' };
    if (!link.recipientCiphertext) {
      return { status: 'unavailable', reasonCode: 'RECIPIENT_DECRYPTION_UNAVAILABLE' };
    }
    try {
      const recipientReference = await input.decryptRecipient(link.recipientCiphertext);
      if (
        !recipientReference ||
        recipientReference.length > 512 ||
        hasControlCharacter(recipientReference)
      ) {
        return { status: 'unavailable', reasonCode: 'RECIPIENT_DECRYPTION_UNAVAILABLE' };
      }
      return { status: 'allowed', recipientReference };
    } catch {
      return { status: 'unavailable', reasonCode: 'RECIPIENT_DECRYPTION_UNAVAILABLE' };
    }
  }
  return { listCurrentAdminRecipients, authorizeForSend };
}

function safeSocketPath(path: string): void {
  try {
    const current = lstatSync(path);
    if (!current.isSocket()) throw new Error('VERIFIER_SOCKET_PATH_INVALID');
    unlinkSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

/** Small private RPC host for the dedicated verifier service UID. */
export function createOpsAlertRecipientVerifierServer(input: {
  socketPath: string;
  service: OpsAlertRecipientVerifierService;
  socketGroupId?: number;
}): { start: () => Promise<void>; close: () => Promise<void> } {
  let server: Server | undefined;
  const handle = (socket: Socket) => {
    let buffer = '';
    let responded = false;
    socket.on('data', (chunk: Buffer) => {
      if (responded) return;
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > 8_192) {
        responded = true;
        socket.end('\n');
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = '';
      void (async () => {
        let request: unknown;
        try {
          request = JSON.parse(line) as unknown;
        } catch {
          responded = true;
          socket.end('\n');
          return;
        }
        if (!isRecord(request) || request.version !== 1 || typeof request.id !== 'string') {
          responded = true;
          socket.end('\n');
          return;
        }
        let result: Record<string, unknown>;
        if (
          request.operation === 'listCurrentAdminRecipients' &&
          Object.keys(request).length === 3
        ) {
          result = await input.service.listCurrentAdminRecipients();
        } else if (
          request.operation === 'authorizeForSend' &&
          Object.keys(request).length === 4 &&
          isIdentity(request.identity)
        ) {
          result = await input.service.authorizeForSend(request.identity);
        } else {
          result = { status: 'unavailable', reasonCode: 'IDENTITY_INVALID' };
        }
        responded = true;
        socket.end(`${JSON.stringify({ version: 1, id: request.id, ...result })}\n`);
      })().catch(() => {
        responded = true;
        socket.end('\n');
      });
    });
  };
  return {
    async start() {
      if (server) return;
      mkdirSync(dirname(input.socketPath), { recursive: true, mode: 0o750 });
      safeSocketPath(input.socketPath);
      server = createServer(handle);
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(input.socketPath, () => {
          server!.off('error', reject);
          try {
            chmodSync(input.socketPath, 0o660);
            if (input.socketGroupId !== undefined) {
              const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
              if (uid < 0) throw new Error('VERIFIER_SOCKET_OWNER_UNAVAILABLE');
              chownSync(input.socketPath, uid, input.socketGroupId);
            }
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
    },
    async close() {
      if (!server) return;
      const current = server;
      server = undefined;
      await new Promise<void>((resolve, reject) =>
        current.close((error) => (error ? reject(error) : resolve()))
      );
      safeSocketPath(input.socketPath);
    }
  };
}
