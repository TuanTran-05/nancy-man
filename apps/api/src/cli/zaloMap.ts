import type { OpsPrincipalRef } from '../../../../packages/contracts/src/opsPrincipal.js';

/** Same shape as the dispatcher's CliIo (OM-19b, CONVENTIONS §H); declared structurally so this file does not depend on it. */
export type ZaloMapIo = { stdout(line: string): void; stderr(line: string): void };

export interface ZaloMapClient {
  setZaloPrincipalMapping(input: {
    legacyPrincipalId: string;
    platformAuthUid: string;
  }): Promise<{ outcome: 'created' | 'unchanged' | 'conflict' }>;
}

export type ZaloMapDeps = { client: ZaloMapClient };

export type OpsCommandRegistrar = (
  name: string,
  handler: (args: readonly string[], io: ZaloMapIo) => Promise<number>
) => void;

/** Principal the CLI signs as: a fixed ops_user identity (ops-web accepts the mapping route only from ops_user). */
export const ZALO_MAP_CLI_PRINCIPAL: OpsPrincipalRef = {
  kind: 'ops_user',
  userId: 'edutrack-ops-cli',
  sessionId: 'cli'
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const AUTH_UID = /^[A-Za-z0-9_-]{1,128}$/u;
const USAGE = 'usage: edutrack-ops zalo-map --legacy <uuid> --auth-uid <id>';

function parseArgs(args: readonly string[]): { legacy: string; authUid: string } | null {
  const seen = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if ((flag !== '--legacy' && flag !== '--auth-uid') || value === undefined || seen.has(flag))
      return null;
    seen.set(flag, value);
  }
  const legacy = seen.get('--legacy');
  const authUid = seen.get('--auth-uid');
  if (!legacy || !authUid || !UUID.test(legacy) || !AUTH_UID.test(authUid)) return null;
  return { legacy, authUid };
}

/**
 * `edutrack-ops zalo-map --legacy <uuid> --auth-uid <id>`: approve the in-place Zalo link transfer
 * from a man account to a Platform staff identity. The write goes through ops-web's internal v2
 * route; the API UID never opens the ops-web SQLite file. Exit: 0 ok/unchanged, 1 conflict or
 * unavailable, 2 usage.
 */
export async function runZaloMapCommand(
  args: readonly string[],
  io: ZaloMapIo,
  deps: ZaloMapDeps
): Promise<number> {
  const parsed = parseArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  try {
    const result = await deps.client.setZaloPrincipalMapping({
      legacyPrincipalId: parsed.legacy,
      platformAuthUid: parsed.authUid
    });
    if (result.outcome === 'conflict') {
      io.stderr(
        'conflict: the legacy account or the auth uid is already mapped to a different identity'
      );
      return 1;
    }
    io.stdout(`zalo-map ${result.outcome}: ${parsed.legacy} -> ${parsed.authUid}`);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : 'ZALO_MAP_FAILED');
    return 1;
  }
}

/** Registers `zalo-map` on the OM-19b dispatcher (`registerOpsCommand`). `makeDeps` is resolved per invocation. */
export function registerZaloMapCommand(
  register: OpsCommandRegistrar,
  makeDeps: () => ZaloMapDeps
): void {
  register('zalo-map', (args, io) => runZaloMapCommand(args, io, makeDeps()));
}
