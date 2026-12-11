import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import {
  readOpsGeneration,
  type OpsRuntimeDatabase
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import { PostgresIngestStore } from '../../../api/src/modules/ingest/postgresIngestStore.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import {
  createPostgresAlertDeliveryStore,
  dispatchPending
} from '../../../notifier/src/outbox/dispatchPending.js';
import type { OpsAlertRecipientVerifier } from '../../../notifier/src/outbox/opsAlertRecipientVerifier.js';
import type { SafeAlert } from '../../../notifier/src/channels/safeAlert.js';
import { PostgresIssueRepository } from '../issues/postgresIssueRepository.js';
import { PostgresProcessorQueue } from '../queue/postgresProcessorQueue.js';
import {
  activateErrorSchema,
  closeErrorAdmission,
  type ErrorParity
} from './errorSchemaCutover.js';

// OM-27d real PostgreSQL fence test. It accepts only the isolated 56471 cluster and orch_om27d_*.
const adminUrl = process.env.OM27D_TEST_ADMIN_URL;
const databaseName = process.env.OM27D_TEST_DATABASE_NAME;
const ownerRole = 'orch_om27d_owner';

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM27D_TEST_ADMIN_URL must target 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om27d_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM27D_TEST_DATABASE_NAME must match orch_om27d_*');
  }
}

describe.skipIf(!adminUrl)('OM-27d error schema cutover fence (real PostgreSQL)', () => {
  let admin: Client;
  let owner: Client;
  let pool: Pool;
  let database: OpsRuntimeDatabase;
  const ingestClientId = randomUUID();

  const query = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await owner.query(sql, parameters)).rows as T[];

  function record(id: string) {
    return {
      id,
      receivedAt: new Date(),
      ingestClientId,
      idempotencyKey: `om27d-${id}`,
      eventId: `evt-${id}`,
      source: 'api',
      payload: {
        envelope: {
          schemaVersion: 1,
          eventId: `evt-${id}`,
          idempotencyKey: `om27d-${id}`,
          error: {},
          context: {}
        }
      },
      payloadHash: 'c'.repeat(64),
      redacted: true
    };
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const found = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [ownerRole]);
    if (found.rowCount === 0) await admin.query(`CREATE ROLE ${ownerRole} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${ownerRole}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    owner = new Client({ connectionString: url.toString() });
    await owner.connect();
    await owner.query(`SET ROLE ${ownerRole}`);
    pool = new Pool({ connectionString: url.toString(), max: 8 });
    database = createPoolDatabase({
      query: async <T>(sql: string, parameters?: readonly unknown[]) =>
        pool.query<T>(sql, parameters as unknown[]),
      connect: async () => {
        const client = await pool.connect();
        await client.query(`SET ROLE ${ownerRole}`);
        return client;
      }
    });
    await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await owner.query(sql, [...parameters])).rows as T[]
      })
    });
    await query(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
       VALUES ($1, 'om27d-client', 'server', 'svc')`,
      [ingestClientId]
    );
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await owner?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${ownerRole}`).catch(() => undefined);
    await admin?.end();
  }, 180_000);

  it('pausedWriterCommitsBeforeWatermark: exclusive close waits for the admitted ingest transaction', async () => {
    const store = new PostgresIngestStore(database);
    const generation = await readOpsGeneration({ query: database.query });
    const queue = new PostgresProcessorQueue(database, generation);
    const issueRepository = new PostgresIssueRepository(database, generation);
    const first = await store.insertRaw(record(randomUUID()));
    const second = await store.insertRaw(record(randomUUID()));
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(false);
    const firstClaim = await queue.claimNext('om27d-worker', new Date(Date.now() + 1000));
    const secondClaim = await queue.claimNext('om27d-worker', new Date(Date.now() + 2000));
    expect(firstClaim?.claimToken).toBeDefined();
    expect(secondClaim?.claimToken).toBeDefined();

    const senderIssueId = randomUUID();
    const senderRuleId = randomUUID();
    const senderNow = new Date();
    await query(
      `INSERT INTO error_issues
        (id, fingerprint, title, source, severity, first_seen_at, last_seen_at)
       VALUES ($1, $2, 'cutover sender fixture', 'api', 'critical', $3, $3)`,
      [senderIssueId, `om27d-s-${senderIssueId}`, senderNow]
    );
    await query(
      `INSERT INTO alert_rules
        (id, rule_name, minimum_severity, notification_channel, destination_reference)
       VALUES ($1, $2, 'critical', 'zalo', 'fixture-recipient')`,
      [senderRuleId, `om27d-s-${senderRuleId}`]
    );
    for (const recipientReference of ['receipt-ref', 'ambiguous-ref']) {
      const alert = {
        severity: 'critical',
        issueId: senderIssueId,
        title: 'Cutover sender fixture',
        service: 'ops-test',
        release: 'fixture',
        occurrenceCount: 1,
        firstSeenAt: senderNow.toISOString(),
        lastSeenAt: senderNow.toISOString(),
        issueUrl: 'https://example.invalid/issues/fixture'
      };
      await query(
        `INSERT INTO alert_deliveries
          (id, issue_id, alert_rule_id, delivery_kind, notification_channel, dedup_key,
           requested_at, metadata, transition_id, principal_ns, principal_id, link_generation, route_key,
           dispatch_state)
         VALUES ($1, $2, $3, 'new', 'zalo', $4, $5, $6::jsonb, $7, 'platform_staff', $8, 7, 'zalo', 'pending')`,
        [
          randomUUID(),
          senderIssueId,
          senderRuleId,
          `om27d-s-${recipientReference}`,
          senderNow,
          JSON.stringify({ alert }),
          `om27d-transition-${recipientReference}`,
          recipientReference
        ]
      );
    }
    const senderStore = createPostgresAlertDeliveryStore(database);
    const recipientChecks: string[] = [];
    const sentRecipients: string[] = [];
    const recipientVerifierStub: OpsAlertRecipientVerifier = {
      listCurrentAdminRecipients: async () => ({
        status: 'available',
        recipients: ['ambiguous-ref', 'receipt-ref'].map((principalId) => ({
          principalNs: 'platform_staff',
          principalId,
          linkGeneration: 7
        }))
      }),
      authorizeForSend: async ({ principalId, linkGeneration }) => {
        recipientChecks.push(`${principalId}:${linkGeneration}`);
        return { status: 'allowed', recipientReference: principalId };
      }
    };
    const providerStub = async (_message: SafeAlert, recipient: string) => {
      sentRecipients.push(recipient);
      if (recipient === 'ambiguous-ref') throw new Error('provider timeout after dispatch');
      return { receiptId: 'provider-stub-receipt-1' };
    };
    const dispatch = () =>
      dispatchPending({
        store: senderStore,
        verifier: recipientVerifierStub,
        send: providerStub,
        now: new Date(),
        signal: new AbortController().signal,
        owner: 'om27d-s-test'
      });
    const senderOutcomes = () =>
      query<{
        recipient_ref: string;
        dispatch_state: string;
        provider_message_id: string | null;
        failure_code: string | null;
      }>(
        `SELECT principal_id AS recipient_ref, dispatch_state, provider_message_id, failure_code
         FROM alert_deliveries WHERE issue_id = $1 ORDER BY principal_id`,
        [senderIssueId]
      );
    const expectedSenderOutcomes = [
      {
        recipient_ref: 'ambiguous-ref',
        dispatch_state: 'ambiguous',
        provider_message_id: null,
        failure_code: 'DELIVERY_AMBIGUOUS'
      },
      {
        recipient_ref: 'receipt-ref',
        dispatch_state: 'sent',
        provider_message_id: 'provider-stub-receipt-1',
        failure_code: null
      }
    ];

    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const writerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let holdCommit = true;
    const delayedDatabase: OpsRuntimeDatabase = {
      query: database.query,
      transaction: (operation) =>
        database.transaction(async (transaction) => {
          const result = await operation(transaction);
          if (holdCommit) {
            holdCommit = false;
            entered();
            await barrier;
          }
          return result;
        })
    };
    const id = randomUUID();
    const writer = new PostgresIngestStore(delayedDatabase).insertRaw(record(id));
    await writerEntered;

    let closeResolved = false;
    const closer = closeErrorAdmission({ database, expectedEpoch: 1n }).finally(() => {
      closeResolved = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(closeResolved).toBe(false);
      await expect(dispatch()).resolves.toEqual({ sent: 1, ambiguous: 1, skipped: 0 });
      expect(recipientChecks.sort()).toEqual(['ambiguous-ref:7', 'receipt-ref:7']);
      expect(sentRecipients.sort()).toEqual(['ambiguous-ref', 'receipt-ref']);
      await expect(senderOutcomes()).resolves.toEqual(expectedSenderOutcomes);
    } finally {
      release();
    }
    await expect(writer).resolves.toEqual({ duplicate: false });
    await closer;
    await expect(
      query<{ id: string }>('SELECT id::text AS id FROM ingest_envelopes WHERE id = $1', [id])
    ).resolves.toEqual([{ id }]);

    const rejected = record(randomUUID());
    await expect(store.insertRaw(rejected)).rejects.toMatchObject({ code: 'OPS_ADMISSION_CLOSED' });
    await expect(
      query('SELECT 1 FROM ingest_idempotency WHERE idempotency_key = $1', [
        rejected.idempotencyKey
      ])
    ).resolves.toEqual([]);

    const completeClaim = async (claimToken: NonNullable<typeof firstClaim>['claimToken']) =>
      issueRepository.withTransaction(claimToken, (transaction) =>
        transaction.markProcessed(claimToken)
      );
    await completeClaim(firstClaim!.claimToken);
    const parity: ErrorParity = {
      ok: true,
      missing: 0,
      unexpected: 0,
      stateMismatch: 0,
      hashMismatch: 0
    };
    const watermark = (epoch: bigint) => ({
      epoch: epoch.toString(),
      envelopesThrough: '2026-12-11T23:59:59.999Z',
      occurrencesThrough: '2026-12-11T23:59:59.999Z',
      capturedAt: '2026-12-12T00:00:00.000Z'
    });
    await expect(
      activateErrorSchema({
        database,
        expectedEpoch: 1n,
        nextVersion: 2,
        parity,
        watermark: watermark(1n)
      })
    ).rejects.toMatchObject({ code: 'OPS_CUTOVER_CLAIMS_NOT_DRAINED' });
    await completeClaim(secondClaim!.claimToken);

    await expect(
      activateErrorSchema({
        database,
        expectedEpoch: 1n,
        nextVersion: 2,
        parity,
        watermark: watermark(1n)
      })
    ).resolves.toEqual({ epoch: 2n });
    await expect(senderOutcomes()).resolves.toEqual(expectedSenderOutcomes);
    await expect(dispatch()).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 0 });
    expect(sentRecipients).toEqual(['ambiguous-ref', 'receipt-ref']);
    expect(recipientChecks).toHaveLength(2);
    await expect(
      issueRepository.withTransaction(firstClaim!.claimToken, (transaction) =>
        transaction.markProcessed(firstClaim!.claimToken)
      )
    ).rejects.toMatchObject({ code: 'OPS_SCHEMA_GENERATION_MISMATCH' });
    await expect(queue.claimNext('om27d-worker', new Date())).rejects.toMatchObject({
      code: 'OPS_SCHEMA_GENERATION_MISMATCH'
    });

    const v2Record = record(randomUUID());
    await expect(store.insertRaw(v2Record)).resolves.toEqual({ duplicate: false });
    await expect(
      query<{ id: string }>('SELECT id::text AS id FROM ingest_envelopes_v2 WHERE id = $1', [
        v2Record.id
      ])
    ).resolves.toEqual([{ id: v2Record.id }]);
    const generation2 = await readOpsGeneration({ query: database.query });
    const queue2 = new PostgresProcessorQueue(database, generation2);
    const issueRepository2 = new PostgresIssueRepository(database, generation2);
    const v2Claim = await queue2.claimNext('om27d-worker-v2', new Date(Date.now() + 3000));
    expect(v2Claim?.envelopeId).toBe(v2Record.id);
    await issueRepository2.withTransaction(v2Claim!.claimToken, (transaction) =>
      transaction.markProcessed(v2Claim!.claimToken)
    );

    await closeErrorAdmission({ database, expectedEpoch: 2n });
    await expect(
      activateErrorSchema({
        database,
        expectedEpoch: 2n,
        nextVersion: 1,
        parity,
        watermark: watermark(2n)
      })
    ).resolves.toEqual({ epoch: 3n });
    await expect(senderOutcomes()).resolves.toEqual(expectedSenderOutcomes);
    await expect(dispatch()).resolves.toEqual({ sent: 0, ambiguous: 0, skipped: 0 });
    expect(sentRecipients).toEqual(['ambiguous-ref', 'receipt-ref']);
    expect(recipientChecks).toHaveLength(2);
    await expect(
      issueRepository2.withTransaction(v2Claim!.claimToken, (transaction) =>
        transaction.markProcessed(v2Claim!.claimToken)
      )
    ).rejects.toMatchObject({ code: 'OPS_SCHEMA_GENERATION_MISMATCH' });
    await expect(queue2.claimNext('om27d-worker-v2', new Date())).rejects.toMatchObject({
      code: 'OPS_SCHEMA_GENERATION_MISMATCH'
    });
    const v1AfterRollback = record(randomUUID());
    await expect(store.insertRaw(v1AfterRollback)).resolves.toEqual({ duplicate: false });
    await expect(
      query<{ id: string }>('SELECT id::text AS id FROM ingest_envelopes WHERE id = $1', [
        v1AfterRollback.id
      ])
    ).resolves.toEqual([{ id: v1AfterRollback.id }]);
    const generation3 = await readOpsGeneration({ query: database.query });
    const queue3 = new PostgresProcessorQueue(database, generation3);
    const issueRepository3 = new PostgresIssueRepository(database, generation3);
    let rollbackClaim = await queue3.claimNext('om27d-worker-v1-after-rollback', new Date());
    while (rollbackClaim && rollbackClaim.envelopeId !== v1AfterRollback.id) {
      await issueRepository3.withTransaction(rollbackClaim.claimToken, (transaction) =>
        transaction.markProcessed(rollbackClaim!.claimToken)
      );
      rollbackClaim = await queue3.claimNext('om27d-worker-v1-after-rollback', new Date());
    }
    expect(rollbackClaim?.envelopeId).toBe(v1AfterRollback.id);
    if (!rollbackClaim) throw new Error('Rollback generation did not expose its v1 envelope');
    await issueRepository3.withTransaction(rollbackClaim!.claimToken, (transaction) =>
      transaction.markProcessed(rollbackClaim!.claimToken)
    );

    await closeErrorAdmission({ database, expectedEpoch: 3n });
    await expect(
      activateErrorSchema({
        database,
        expectedEpoch: 3n,
        nextVersion: 2,
        parity: { ...parity, ok: false, missing: 1 },
        watermark: watermark(3n)
      })
    ).rejects.toMatchObject({ code: 'OPS_CUTOVER_PARITY_FAILED' });
    await expect(readOpsGeneration({ query: database.query })).resolves.toMatchObject({
      admission: 'closed',
      schemaVersion: 1,
      epoch: 3n
    });
  }, 30_000);
});
