import { isDirectEntrypoint } from './entrypoint.js';
import { configureOpsSecretDirectory } from './credentialDirectory.js';

export type CliIo = { stdout(line: string): void; stderr(line: string): void };
export type OpsCommandHandler = (args: readonly string[], io: CliIo) => Promise<number>;

const commands = new Map<string, OpsCommandHandler>();
const SAFE_ERROR_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

function safeErrorDiagnostic(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; name?: unknown };
    if (typeof candidate.code === 'string' && SAFE_ERROR_TOKEN.test(candidate.code)) {
      return candidate.code;
    }
    if (typeof candidate.name === 'string' && SAFE_ERROR_TOKEN.test(candidate.name)) {
      return candidate.name;
    }
  }
  return 'UnknownError';
}

/** P2/P3 and OM-17 register `status`, `totp-*`, `zalo-map`, ...; re-registering a name replaces it. */
export function registerOpsCommand(name: string, handler: OpsCommandHandler): void {
  commands.set(name, handler);
}

export async function runOpsCli(args: readonly string[], io: CliIo): Promise<number> {
  const [name, ...rest] = args;
  const handler = name ? commands.get(name) : undefined;
  if (!handler) {
    io.stderr(`unknown command${name ? `: ${name}` : ''}`);
    io.stderr(`usage: edutrack-ops <${[...commands.keys()].sort().join('|')}> [...args]`);
    return 2;
  }
  try {
    return await handler(rest, io);
  } catch (error) {
    // Never print error detail: it may carry connection strings or secrets.
    io.stderr(`${name} failed (${safeErrorDiagnostic(error)})`);
    return 1;
  }
}

export async function runOpsCliEntrypoint(
  args: readonly string[],
  io: CliIo,
  environment: NodeJS.ProcessEnv = process.env
): Promise<number> {
  try {
    configureOpsSecretDirectory(environment);
  } catch (error) {
    io.stderr(`ops cli configuration failed (${safeErrorDiagnostic(error)})`);
    return 1;
  }
  return runOpsCli(args, io);
}

// Built-in commands (lazy default dependencies, built only when the command runs).
import { registerDefaultFreezeCommand } from './freeze.js';
import { registerDefaultFlagsCommand } from './flags.js';
import { registerDefaultStatusCommand } from './opsStatus.js';
import { registerDefaultPlatformTotpCommands } from './platformTotpCli.js';
registerDefaultFreezeCommand(registerOpsCommand);
registerDefaultFlagsCommand(registerOpsCommand);
registerDefaultStatusCommand(registerOpsCommand);
registerDefaultPlatformTotpCommands(registerOpsCommand);

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  void runOpsCliEntrypoint(process.argv.slice(2), {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  }).then((code) => process.exit(code));
}
