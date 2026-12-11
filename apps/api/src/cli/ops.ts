import { pathToFileURL } from 'node:url';

export type CliIo = { stdout(line: string): void; stderr(line: string): void };
export type OpsCommandHandler = (args: readonly string[], io: CliIo) => Promise<number>;

const commands = new Map<string, OpsCommandHandler>();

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
  } catch {
    // Never print error detail: it may carry connection strings or secrets.
    io.stderr(`${name} failed`);
    return 1;
  }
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runOpsCli(process.argv.slice(2), {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  }).then((code) => process.exit(code));
}
