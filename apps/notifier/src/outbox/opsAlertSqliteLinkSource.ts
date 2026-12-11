import Database from 'better-sqlite3';

import type {
  OpsAlertLinkRecord,
  OpsAlertRecipientIdentity,
  OpsAlertRecipientLinkSource
} from './opsAlertRecipientVerifier.js';

type LinkRow = {
  linkId: unknown;
  principalNs: unknown;
  principalId: unknown;
  linkGeneration: unknown;
  active: unknown;
  recipientCiphertext: unknown;
};

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNullableGeneration(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function asLinkRecord(row: LinkRow): OpsAlertLinkRecord {
  return {
    linkId: typeof row.linkId === 'string' ? row.linkId : '',
    principalNs: asNullableString(row.principalNs),
    principalId: asNullableString(row.principalId),
    linkGeneration: asNullableGeneration(row.linkGeneration),
    active: row.active === 1,
    recipientCiphertext: asNullableString(row.recipientCiphertext)
  };
}

const linkIdentityColumns = `
  principal_id AS linkId,
  principal_ns AS principalNs,
  principal_id AS principalId,
  link_generation AS linkGeneration,
  CASE WHEN disabled_at IS NULL THEN 1 ELSE 0 END AS active
`;

/** Opens OM-18 link state read-only and exposes only fixed link-table operations. */
export function openOpsAlertSqliteLinkSource(path: string): OpsAlertRecipientLinkSource & {
  close: () => void;
} {
  const database = new Database(path, { readonly: true, fileMustExist: true });
  const listActive = database.prepare(
    `SELECT ${linkIdentityColumns}, NULL AS recipientCiphertext
       FROM zalo_links WHERE disabled_at IS NULL ORDER BY principal_id`
  );
  let findByPrincipal: ReturnType<typeof database.prepare> | undefined;

  return {
    async listActiveZaloLinks() {
      return (listActive.all() as LinkRow[]).map(asLinkRecord);
    },
    async findActiveZaloLink(identity: OpsAlertRecipientIdentity) {
      findByPrincipal ??= database.prepare(
        `SELECT ${linkIdentityColumns}, chat_id_ciphertext AS recipientCiphertext
           FROM zalo_links WHERE principal_id = ? LIMIT 1`
      );
      const row = findByPrincipal.get(identity.principalId) as LinkRow | undefined;
      return row ? asLinkRecord(row) : null;
    },
    close() {
      database.close();
    }
  };
}
