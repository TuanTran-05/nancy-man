import { Pool } from 'pg';
import { createDecipheriv } from 'node:crypto';

import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';
import {
  createOpsAlertRecipientVerifierServer,
  createOpsAlertRecipientVerifierService,
  createPostgresPlatformAdminVerifier,
  type OpsAlertRecipientLinkSource
} from '../outbox/opsAlertRecipientVerifier.js';
import { openOpsAlertSqliteLinkSource } from '../outbox/opsAlertSqliteLinkSource.js';
import {
  readOpsAlertVerifierServiceConfig,
  type OpsAlertVerifierServiceConfig
} from './notifierConfig.js';

type PlatformVerifierDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
  end: () => Promise<void>;
};

export type OpsAlertVerifierServiceDependencies = {
  resolveSecret?: (reference: string) => Promise<string | null>;
  connectPlatformVerifierDatabase?: (connectionString: string) => Promise<PlatformVerifierDatabase>;
  linkSource?: OpsAlertRecipientLinkSource;
  closeLinkSource?: () => void;
  decryptRecipient?: (ciphertext: string, key: string) => Promise<string | null>;
  socketGroupId?: number;
  listenFd?: number | null;
};

function decryptCurrentRecipient(ciphertext: string, encodedKey: string): Promise<string | null> {
  try {
    const key = Buffer.from(encodedKey, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encodedKey) return Promise.resolve(null);
    const fields = ciphertext.split('.');
    if (fields.length !== 4 || fields[0] !== 'v1') return Promise.resolve(null);
    const iv = Buffer.from(fields[1]!, 'base64url');
    const tag = Buffer.from(fields[2]!, 'base64url');
    const encrypted = Buffer.from(fields[3]!, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return Promise.resolve(null);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Promise.resolve(
      Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
    );
  } catch {
    return Promise.resolve(null);
  }
}

export async function startOpsAlertRecipientVerifierService(
  environment: Readonly<Record<string, string | undefined>>,
  dependencies: OpsAlertVerifierServiceDependencies = {}
): Promise<{ close: () => Promise<void> }> {
  let config: OpsAlertVerifierServiceConfig;
  try {
    config = readOpsAlertVerifierServiceConfig(environment);
  } catch (error) {
    throw new Error('NOTIFIER_ALERT_CONFIG_INVALID', { cause: error });
  }
  if (
    dependencies.socketGroupId !== undefined &&
    (!Number.isSafeInteger(dependencies.socketGroupId) || dependencies.socketGroupId < 0)
  ) {
    throw new Error('NOTIFIER_ALERT_CONFIG_INVALID');
  }

  const resolver = new FileSecretResolver(config.secretDirectory);
  const resolveSecret = dependencies.resolveSecret ?? ((reference) => resolver.resolve(reference));
  let connectionString: string | null;
  let recipientKey: string | null;
  try {
    [connectionString, recipientKey] = await Promise.all([
      resolveSecret(config.platformDatabaseUrlReference),
      resolveSecret(config.recipientDecryptionKeyReference)
    ]);
  } catch {
    throw new Error('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE');
  }
  if (!connectionString || !recipientKey) throw new Error('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE');

  const connectPlatformVerifierDatabase =
    dependencies.connectPlatformVerifierDatabase ??
    (async (url: string): Promise<PlatformVerifierDatabase> => {
      const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2_000 });
      return {
        query: <T>(sql: string, parameters?: readonly unknown[]) =>
          pool
            .query(sql, parameters ? [...parameters] : [])
            .then((result) => ({ rows: result.rows as T[] })),
        end: () => pool.end()
      };
    });

  let database: PlatformVerifierDatabase | undefined;
  let linkSource: (OpsAlertRecipientLinkSource & { close?: () => void }) | undefined;
  let closeLinkSource = dependencies.closeLinkSource;
  let server: ReturnType<typeof createOpsAlertRecipientVerifierServer> | undefined;
  try {
    database = await connectPlatformVerifierDatabase(connectionString);
    const platformAdminVerifier = createPostgresPlatformAdminVerifier(database);
    await platformAdminVerifier.assertReady();
    if (dependencies.linkSource) {
      linkSource = dependencies.linkSource;
    } else {
      linkSource = openOpsAlertSqliteLinkSource(config.linkDatabasePath);
      closeLinkSource ??= linkSource.close;
    }
    const service = createOpsAlertRecipientVerifierService({
      linkSource,
      platformAdminVerifier,
      decryptRecipient: (ciphertext) =>
        (dependencies.decryptRecipient ?? decryptCurrentRecipient)(ciphertext, recipientKey)
    });
    server = createOpsAlertRecipientVerifierServer({
      socketPath: config.socketPath,
      service,
      ...(dependencies.socketGroupId !== undefined
        ? { socketGroupId: dependencies.socketGroupId }
        : {}),
      ...(dependencies.listenFd !== undefined && dependencies.listenFd !== null
        ? { listenFd: dependencies.listenFd }
        : {})
    });
    await server.start();
    return {
      close: async () => {
        try {
          await server?.close();
        } finally {
          try {
            closeLinkSource?.();
          } finally {
            await database?.end();
          }
        }
      }
    };
  } catch {
    await server?.close().catch(() => undefined);
    try {
      closeLinkSource?.();
    } catch {
      // Startup remains fail-closed; preserve only the stable public error code.
    }
    await database?.end().catch(() => undefined);
    throw new Error('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE');
  }
}
