import { isAbsolute, normalize } from 'node:path';

type Environment = Readonly<Record<string, string | undefined>>;

const credentialReference = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u;
const allowedZaloHosts = new Set(['openapi.zalo.me']);

function required(environment: Environment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function requiredReference(environment: Environment, name: string): string {
  const value = required(environment, name);
  if (!credentialReference.test(value)) throw new Error(`${name} must be a credential reference`);
  return value;
}

function socketPath(environment: Environment): string {
  const value = required(environment, 'OPS_ALERT_VERIFIER_SOCKET_PATH');
  if (
    !isAbsolute(value) ||
    normalize(value) !== value ||
    !value.endsWith('.sock') ||
    /\/(?:public|web|www|htdocs)(?:\/|$)/iu.test(value)
  ) {
    throw new Error('OPS_ALERT_VERIFIER_SOCKET_PATH must be a private absolute socket path');
  }
  return value;
}

export type OpsAlertRuntimeConfig = {
  channel: 'zalo';
  endpoint: string;
  accessTokenReference: string;
  verifierSocketPath: string;
  secretDirectory: string;
};

export function readOpsAlertRuntimeConfig(environment: Environment): OpsAlertRuntimeConfig {
  if (environment.OPS_ALERT_ZALO_ACCESS_TOKEN) {
    throw new Error('OPS_ALERT_ZALO_ACCESS_TOKEN is forbidden; use a credential reference');
  }
  if (required(environment, 'OPS_ALERT_CHANNEL') !== 'zalo') {
    throw new Error('OPS_ALERT_CHANNEL must be zalo');
  }
  const endpoint = required(environment, 'OPS_ALERT_ZALO_ENDPOINT');
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch (error) {
    throw new Error('OPS_ALERT_ZALO_ENDPOINT must be an allowlisted HTTPS URL', { cause: error });
  }
  if (
    parsed.protocol !== 'https:' ||
    !allowedZaloHosts.has(parsed.hostname.toLowerCase()) ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    parsed.search !== ''
  ) {
    throw new Error('OPS_ALERT_ZALO_ENDPOINT must be an allowlisted HTTPS URL');
  }
  const secretDirectory = required(environment, 'OPS_SECRET_DIRECTORY');
  if (!isAbsolute(secretDirectory) || normalize(secretDirectory) !== secretDirectory) {
    throw new Error('OPS_SECRET_DIRECTORY must be an absolute directory');
  }
  return {
    channel: 'zalo',
    endpoint,
    accessTokenReference: requiredReference(environment, 'OPS_ALERT_ZALO_ACCESS_TOKEN_REFERENCE'),
    verifierSocketPath: socketPath(environment),
    secretDirectory
  };
}

export type OpsAlertVerifierServiceConfig = {
  socketPath: string;
  linkDatabasePath: string;
  platformDatabaseUrlReference: string;
  recipientDecryptionKeyReference: string;
  secretDirectory: string;
};

/** These verifier-only references are never included in notifier runtime config. */
export function readOpsAlertVerifierServiceConfig(
  environment: Environment
): OpsAlertVerifierServiceConfig {
  if (
    environment.OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL ||
    environment.OPS_ALERT_RECIPIENT_DECRYPTION_KEY
  ) {
    throw new Error('Raw verifier secrets are forbidden; use credential references');
  }
  const socket = socketPath(environment);
  const secretDirectory = required(environment, 'OPS_SECRET_DIRECTORY');
  if (!isAbsolute(secretDirectory) || normalize(secretDirectory) !== secretDirectory) {
    throw new Error('OPS_SECRET_DIRECTORY must be an absolute directory');
  }
  const linkDatabasePath = required(environment, 'OPS_ALERT_LINK_DATABASE_PATH');
  if (!isAbsolute(linkDatabasePath) || normalize(linkDatabasePath) !== linkDatabasePath) {
    throw new Error('OPS_ALERT_LINK_DATABASE_PATH must be an absolute file path');
  }
  return {
    socketPath: socket,
    linkDatabasePath,
    platformDatabaseUrlReference: requiredReference(
      environment,
      'OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE'
    ),
    recipientDecryptionKeyReference: requiredReference(
      environment,
      'OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE'
    ),
    secretDirectory
  };
}

export function readNotifierPollInterval(environment: Environment): number {
  const configured = environment.OPS_NOTIFIER_POLL_MS;
  if (configured === undefined) return 1_000;
  if (!/^[0-9]{1,4}$/.test(configured)) {
    throw new Error('OPS_NOTIFIER_POLL_MS must be a whole-number poll interval');
  }
  const pollIntervalMs = Number(configured);
  if (pollIntervalMs < 250 || pollIntervalMs > 5_000) {
    throw new Error('OPS_NOTIFIER_POLL_MS must be between 250 and 5000 milliseconds');
  }
  return pollIntervalMs;
}
