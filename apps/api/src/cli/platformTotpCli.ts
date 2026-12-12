import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { getuid, stdin, stdout } from 'node:process';

import { Pool } from 'pg';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import { FileSecretResolver } from '../../../../packages/security/src/fileSecretResolver.js';
import {
  createPlatformTotpService,
  type PlatformStaffDirectory,
  type PlatformTotpService
} from '../modules/auth/platformTotpService.js';
import { PostgresPlatformTotpRepository } from '../modules/auth/postgresPlatformTotpRepository.js';
import { readOpsRuntimeConfig } from '../runtime/runtimeConfig.js';
import { createPoolDatabase } from '../runtime/poolDatabase.js';
import type { CliIo, OpsCommandHandler } from './ops.js';
import type { OpsPrincipalRef } from '../../../../packages/contracts/src/opsPrincipal.js';

export type TotpTerminalIo = {
  isTty: boolean;
  showQr: (uri: string) => Promise<void>;
  readCode: () => Promise<string>;
  writeStatus: (code: string) => void;
};

const AUTH_UID = /^[A-Za-z0-9:_-]{1,256}$/u;
const PLATFORM_TOTP_DATABASE_URL_REFERENCE = 'ops-platform-totp-enroller-database-url';

type PlatformTotpCliInput = {
  mode: 'enroll' | 'reset' | 'rotate';
  authUid: string;
  io: TotpTerminalIo;
  directory: PlatformStaffDirectory;
  service: PlatformTotpService;
};

export async function runPlatformTotpCli(input: PlatformTotpCliInput): Promise<number> {
  if (!input.io.isTty) return 2;
  if (!AUTH_UID.test(input.authUid)) {
    input.io.writeStatus('PLATFORM_ADMIN_REQUIRED');
    return 2;
  }
  try {
    const staff = await input.directory.verifyAdminByAuthUid(input.authUid);
    if (!staff.active || !staff.isAdmin) {
      input.io.writeStatus('PLATFORM_ADMIN_REQUIRED');
      return 1;
    }
    if (typeof getuid !== 'function') {
      input.io.writeStatus('PLATFORM_OPERATOR_ID_UNAVAILABLE');
      return 1;
    }
    const now = new Date();
    const operatorUid = getuid();
    const actor: OpsPrincipalRef = {
      kind: 'ops_user',
      userId: `host-uid-${operatorUid}`,
      sessionId: randomUUID()
    };
    const pending = await input.service.beginEnrollment({
      authUid: input.authUid,
      mode: input.mode,
      now,
      actor,
      actorDisplay: `Host UID ${operatorUid}`,
      requestId: randomUUID()
    });
    await input.io.showQr(pending.otpauthUri);
    const code = (await input.io.readCode()).trim();
    const result = await input.service.confirmEnrollment({
      pendingId: pending.pendingId,
      authUid: input.authUid,
      code,
      now: new Date()
    });
    if (!Number.isSafeInteger(result.factorGeneration) || result.factorGeneration < 1) {
      input.io.writeStatus('TOTP_ENROLLMENT_FAILED');
      return 1;
    }
    input.io.writeStatus(input.mode === 'rotate' ? 'TOTP_ROTATED' : 'TOTP_ENROLLED');
    return 0;
  } catch {
    // Deliberately discard errors: repository/driver errors can contain a DSN or secret material.
    input.io.writeStatus('TOTP_ENROLLMENT_FAILED');
    return 1;
  }
}

export function parsePlatformTotpCommandArgs(args: readonly string[]): { authUid: string } | null {
  if (args.length !== 2 || args[0] !== '--auth-uid' || !AUTH_UID.test(args[1] ?? '')) return null;
  return { authUid: args[1]! };
}

type QrRendererChild = {
  stdin: { end(value: string): void };
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null) => void): unknown;
};
type QrRendererSpawn = (
  command: string,
  args: string[],
  options: { stdio: ['pipe', 'inherit', 'inherit'] }
) => QrRendererChild;

export function createTotpQrRenderer(
  spawnProcess: QrRendererSpawn = spawn as unknown as QrRendererSpawn
): (uri: string) => Promise<void> {
  return (uri) =>
    new Promise((resolve, reject) => {
      // The URI is sent over stdin only. It never appears in process arguments or a file.
      const renderer = spawnProcess('qrencode', ['-t', 'ANSIUTF8'], {
        stdio: ['pipe', 'inherit', 'inherit']
      });
      renderer.once('error', () => reject(new Error('QR_RENDERER_UNAVAILABLE')));
      renderer.once('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error('QR_RENDERER_FAILED'));
      });
      renderer.stdin.end(`${uri}\n`);
    });
}

const showQrInTerminal = createTotpQrRenderer();

function readTotpCode(): Promise<string> {
  const terminal = createInterface({ input: stdin, output: stdout });
  return terminal.question('Authenticator code: ').finally(() => terminal.close());
}

async function buildDefaultPlatformTotpCliDependencies(): Promise<{
  directory: PlatformStaffDirectory;
  service: PlatformTotpService;
  close(): Promise<void>;
}> {
  const config = readOpsRuntimeConfig(process.env);
  const resolver = new FileSecretResolver(config.secretDirectory);
  const platformDatabaseUrlReference =
    process.env.OPS_PLATFORM_TOTP_ENROLLER_DATABASE_URL_REFERENCE ??
    PLATFORM_TOTP_DATABASE_URL_REFERENCE;
  const [opsDatabaseUrl, platformDatabaseUrl, encryptionKeyText] = await Promise.all([
    resolver.resolve(config.databaseUrlReference),
    resolver.resolve(platformDatabaseUrlReference),
    resolver.resolve(config.mfaEncryptionKeyReference)
  ]);
  if (!opsDatabaseUrl || !platformDatabaseUrl || !encryptionKeyText) {
    throw new Error('Platform TOTP CLI credentials are unavailable');
  }
  const encryptionKey = Buffer.from(encryptionKeyText, 'base64url');
  if (encryptionKey.length !== 32) throw new Error('Platform TOTP CLI credentials are unavailable');
  const opsPool = getOpsPool(opsDatabaseUrl, { max: 1, connectionTimeoutMillis: 5_000 });
  const platformPool = new Pool({
    connectionString: platformDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000
  });
  const directory: PlatformStaffDirectory = {
    async verifyAdminByAuthUid(authUid) {
      const result = await platformPool.query<{ active: boolean; is_admin: boolean }>(
        'SELECT active, is_admin FROM ops_bridge.verify_admin_for_enrollment($1)',
        [authUid]
      );
      const row = result.rows[0];
      return { active: row?.active === true, isAdmin: row?.is_admin === true };
    }
  };
  const service = createPlatformTotpService({
    repository: new PostgresPlatformTotpRepository(createPoolDatabase(opsPool)),
    directory,
    encryptionKey
  });
  return {
    directory,
    service,
    close: async () => {
      await Promise.all([opsPool.end(), platformPool.end()]);
    }
  };
}

function defaultHandler(mode: 'enroll' | 'reset' | 'rotate'): OpsCommandHandler {
  return async (args: readonly string[], cliIo: CliIo) => {
    if (!stdin.isTTY || !stdout.isTTY) {
      cliIo.stderr('TOTP_TTY_REQUIRED');
      return 2;
    }
    const parsed = parsePlatformTotpCommandArgs(args);
    if (!parsed) {
      cliIo.stderr(`usage: edutrack-ops totp-${mode} --auth-uid <authUid>`);
      return 2;
    }
    let deps: Awaited<ReturnType<typeof buildDefaultPlatformTotpCliDependencies>> | undefined;
    try {
      deps = await buildDefaultPlatformTotpCliDependencies();
      return await runPlatformTotpCli({
        mode,
        authUid: parsed.authUid,
        directory: deps.directory,
        service: deps.service,
        io: {
          isTty: true,
          showQr: showQrInTerminal,
          readCode: readTotpCode,
          writeStatus: cliIo.stdout
        }
      });
    } catch {
      cliIo.stderr('TOTP_ENROLLMENT_FAILED');
      return 1;
    } finally {
      await deps?.close();
    }
  };
}

export function registerDefaultPlatformTotpCommands(
  register: (name: string, handler: OpsCommandHandler) => void
): void {
  register('totp-enroll', defaultHandler('enroll'));
  register('totp-reset', defaultHandler('reset'));
  register('totp-rotate', defaultHandler('rotate'));
}
