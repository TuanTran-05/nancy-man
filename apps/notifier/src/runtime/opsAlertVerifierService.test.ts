import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { encryptSecret } from '../../../web/src/server/security/crypto.js';
import {
  createUnixSocketOpsAlertRecipientVerifier,
  type OpsAlertRecipientIdentity
} from '../outbox/opsAlertRecipientVerifier.js';
import { openOpsAlertSqliteLinkSource } from '../outbox/opsAlertSqliteLinkSource.js';
import { startOpsAlertRecipientVerifierService } from './opsAlertVerifierService.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe('Ops alert verifier service composition', () => {
  it('lists identities without reading recipient ciphertext before final authorization', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om28-verifier-link-list-'));
    directories.push(directory);
    const linkDatabasePath = join(directory, 'ops.sqlite');
    const seed = new Database(linkDatabasePath);
    seed.exec(`
      CREATE TABLE zalo_links (
        principal_id TEXT PRIMARY KEY,
        principal_ns TEXT NOT NULL,
        link_generation INTEGER NOT NULL,
        disabled_at TEXT
      );
    `);
    seed
      .prepare('INSERT INTO zalo_links (principal_id, principal_ns, link_generation) VALUES (?, ?, ?)')
      .run('platform-auth-uid', 'platform_staff', 9);
    seed.close();

    const links = openOpsAlertSqliteLinkSource(linkDatabasePath);
    try {
      await expect(links.listActiveZaloLinks()).resolves.toEqual([
        {
          linkId: 'platform-auth-uid',
          principalNs: 'platform_staff',
          principalId: 'platform-auth-uid',
          linkGeneration: 9,
          active: true,
          recipientCiphertext: null
        }
      ]);
    } finally {
      links.close();
    }
  });

  it('composes the read-only OM-18 source, PM-C helper, and existing recipient decryptor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om28-verifier-service-'));
    directories.push(directory);
    const linkDatabasePath = join(directory, 'ops.sqlite');
    const socketPath = join(directory, 'alert-recipient-verifier.sock');
    const key = Buffer.alloc(32, 7);
    const seed = new Database(linkDatabasePath);
    seed.exec(`
      CREATE TABLE zalo_links (
        principal_id TEXT PRIMARY KEY,
        chat_id_hash TEXT NOT NULL,
        chat_id_ciphertext TEXT NOT NULL,
        linked_at TEXT NOT NULL,
        last_seen_at TEXT,
        disabled_at TEXT,
        link_generation INTEGER NOT NULL DEFAULT 1,
        principal_ns TEXT NOT NULL DEFAULT 'ops_user'
      );
      CREATE TABLE accounts (id TEXT PRIMARY KEY, is_admin INTEGER NOT NULL);
    `);
    seed.pragma('journal_mode = WAL');
    seed.pragma('wal_autocheckpoint = 0');
    seed
      .prepare(
        `INSERT INTO zalo_links (
          principal_id, chat_id_hash, chat_id_ciphertext, linked_at,
          link_generation, principal_ns
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        'platform-auth-uid',
        'hash-only',
        encryptSecret('one-use-chat-reference', key),
        '2026-12-01T00:00:00.000Z',
        9,
        'platform_staff'
      );
    seed.prepare('INSERT INTO accounts (id, is_admin) VALUES (?, ?)').run('ops-account', 1);
    const walReader = new Database(linkDatabasePath);
    walReader.pragma('journal_mode = WAL');
    seed.close();

    const helperQueries: string[] = [];
    let ended = false;
    const service = await startOpsAlertRecipientVerifierService(
      {
        OPS_ALERT_VERIFIER_SOCKET_PATH: socketPath,
        OPS_ALERT_LINK_DATABASE_PATH: linkDatabasePath,
        OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: 'platform-db-url',
        OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE: 'recipient-key',
        OPS_SECRET_DIRECTORY: join(directory, 'credentials')
      },
      {
        resolveSecret: async (reference) => {
          if (reference === 'platform-db-url') return 'postgres://verifier.invalid/test';
          if (reference === 'recipient-key') return key.toString('base64');
          return null;
        },
        connectPlatformVerifierDatabase: async (connectionString) => {
          expect(connectionString).toBe('postgres://verifier.invalid/test');
          return {
            query: async <T>(sql: string): Promise<{ rows: T[] }> => {
              helperQueries.push(sql);
              if (sql.includes('to_regprocedure')) {
                return {
                  rows: [{ function_exists: true, can_execute: true } as T]
                };
              }
              if (sql.includes('ops_bridge.verify_admin_for_alert')) {
                return { rows: [{ active: true, is_admin: true } as T] };
              }
              throw new Error('unexpected Platform verifier query');
            },
            end: async () => {
              ended = true;
            }
          };
        }
      }
    );

    try {
      const verifier = createUnixSocketOpsAlertRecipientVerifier({ socketPath });
      const identity: OpsAlertRecipientIdentity = {
        principalNs: 'platform_staff',
        principalId: 'platform-auth-uid',
        linkGeneration: 9
      };
      await expect(verifier.listCurrentAdminRecipients()).resolves.toEqual({
        status: 'available',
        recipients: [identity]
      });
      await expect(verifier.authorizeForSend(identity)).resolves.toEqual({
        status: 'allowed',
        recipientReference: 'one-use-chat-reference'
      });
      expect(helperQueries.some((sql) => sql.includes('ops_bridge.verify_admin_for_alert'))).toBe(
        true
      );
      expect(helperQueries.join('\n')).not.toMatch(/ops_users|accounts/iu);
    } finally {
      await service.close();
    }

    const verifyReadOnly = new Database(linkDatabasePath, { readonly: true, fileMustExist: true });
    expect(
      verifyReadOnly.prepare('SELECT principal_id, link_generation FROM zalo_links').all()
    ).toEqual([{ principal_id: 'platform-auth-uid', link_generation: 9 }]);
    expect(ended).toBe(true);
    verifyReadOnly.close();
    walReader.close();
  });
});
