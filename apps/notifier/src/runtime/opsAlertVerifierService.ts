import {
  createOpsAlertRecipientVerifierServer,
  createOpsAlertRecipientVerifierService,
  createPostgresPlatformAdminVerifier,
  type OpsAlertLinkRecord
} from '../outbox/opsAlertRecipientVerifier.js';
import {
  readOpsAlertVerifierServiceConfig,
  type OpsAlertVerifierServiceConfig
} from './notifierConfig.js';

export async function startOpsAlertRecipientVerifierService(
  environment: Readonly<Record<string, string | undefined>>,
  dependencies: {
    resolveSecret?: (reference: string) => Promise<string | null>;
    connectPlatformVerifierDatabase?: (connectionString: string) => Promise<{
      query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
      end: () => Promise<void>;
    }>;
    linkSource: {
      listActiveZaloLinks: () => Promise<OpsAlertLinkRecord[]>;
      findActiveZaloLink: Parameters<
        typeof createOpsAlertRecipientVerifierService
      >[0]['linkSource']['findActiveZaloLink'];
      quarantineLink: Parameters<
        typeof createOpsAlertRecipientVerifierService
      >[0]['linkSource']['quarantineLink'];
    };
    decryptRecipient: (ciphertext: string, key: string) => Promise<string | null>;
    socketGroupId: number;
  }
): Promise<{ close: () => Promise<void> }> {
  let config: OpsAlertVerifierServiceConfig;
  try {
    config = readOpsAlertVerifierServiceConfig(environment);
  } catch (error) {
    throw new Error('NOTIFIER_ALERT_CONFIG_INVALID', { cause: error });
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
  if (!Number.isSafeInteger(dependencies.socketGroupId) || dependencies.socketGroupId < 0) {
    throw new Error('NOTIFIER_ALERT_CONFIG_INVALID');
  }

  const connectPlatformVerifierDatabase =
    dependencies.connectPlatformVerifierDatabase ??
    (async (url: string) => {
      const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2_000 });
      return {
        query: <T>(sql: string, parameters?: readonly unknown[]) =>
          pool
            .query(sql, parameters ? [...parameters] : [])
            .then((result) => ({ rows: result.rows as T[] })),
        end: () => pool.end()
      };
    });
  let database: Awaited<ReturnType<typeof connectPlatformVerifierDatabase>> | undefined;
  let server: ReturnType<typeof createOpsAlertRecipientVerifierServer> | undefined;
  try {
    database = await connectPlatformVerifierDatabase(connectionString);
    const platformAdminVerifier = createPostgresPlatformAdminVerifier(database);
    await platformAdminVerifier.assertReady();
    const service = createOpsAlertRecipientVerifierService({
      linkSource: dependencies.linkSource,
      platformAdminVerifier,
      decryptRecipient: (ciphertext) => dependencies.decryptRecipient(ciphertext, recipientKey)
    });
    server = createOpsAlertRecipientVerifierServer({
      socketPath: config.socketPath,
      service,
      socketGroupId: dependencies.socketGroupId
    });
    await server.start();
    return {
      close: async () => {
        try {
          await server?.close();
        } finally {
          await database?.end();
        }
      }
    };
  } catch {
    await server?.close().catch(() => undefined);
    await database?.end().catch(() => undefined);
    throw new Error('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE');
  }
}
import { Pool } from 'pg';

import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';
