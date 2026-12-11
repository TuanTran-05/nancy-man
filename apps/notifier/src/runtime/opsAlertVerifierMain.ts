import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { startOpsAlertRecipientVerifierService } from './opsAlertVerifierService.js';

export function readSystemdVerifierListenFd(
  environment: Readonly<Record<string, string | undefined>>,
  processId = process.pid
): number {
  if (
    environment.LISTEN_PID !== String(processId) ||
    environment.LISTEN_FDS !== '1' ||
    environment.LISTEN_FDNAMES !== 'alert-recipient-verifier'
  ) {
    throw new Error('NOTIFIER_ALERT_VERIFIER_SOCKET_UNAVAILABLE');
  }
  return 3;
}

export async function startOpsAlertVerifierHost(
  environment: NodeJS.ProcessEnv = process.env
): Promise<{ close: () => Promise<void> }> {
  const listenFd = readSystemdVerifierListenFd(environment);
  return startOpsAlertRecipientVerifierService(environment, { listenFd });
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  void startOpsAlertVerifierHost()
    .then((host) => {
      const close = () => {
        void host.close().catch(() => {
          process.exitCode = 1;
        });
      };
      process.once('SIGTERM', close);
      process.once('SIGINT', close);
    })
    .catch(() => {
      process.stderr.write('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE\n');
      process.exitCode = 1;
    });
}
