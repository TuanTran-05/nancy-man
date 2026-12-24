import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { opsMigrationManifest } from '../../../../packages/db/src/migrationManifest.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { createPostgresAlertDeliveryStore } from './dispatchPending.js';
import { PostgresAlertOutbox } from './postgresAlertOutbox.js';
import { PostgresAlertScheduler } from './postgresAlertScheduler.js';

const adminUrl = process.env.OM28_TEST_ADMIN_URL;
const databaseName = process.env.OM28_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy')
    throw new Error('OM28_TEST_ADMIN_URL must target 127.0.0.1:56471 as deploy');
  if (!databaseName || !/^orch_om28_[a-z0-9_]+$/u.test(databaseName))
    throw new Error('OM28_TEST_DATABASE_NAME must match orch_om28_*');
}

describe.skipIf(!adminUrl)('OM-28 sender lease (real PostgreSQL)', () => {
  let admin: Client;
  let first: Client;
  let second: Client;
  let pool: Pool;

  const database = (client: Client) => ({
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
      rows: (await client.query(sql, [...parameters])).rows as T[]
    })
  });

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const target = new URL(adminUrl!);
    target.pathname = `/${databaseName}`;
    first = new Client({ connectionString: target.toString() });
    second = new Client({ connectionString: target.toString() });
    pool = new Pool({ connectionString: target.toString() });
    await Promise.all([first.connect(), second.connect()]);
    for (const id of [
      '0001_ops_foundation',
      '0002_error_operations',
      '0009_alert_delivery_outbox'
    ]) {
      const migration = opsMigrationManifest.find((entry) => entry.id === id)!;
      await first.query(migration.sql);
    }

    await first.query(
      `INSERT INTO error_issues
        (id, fingerprint, title, source, severity, first_seen_at, last_seen_at)
       VALUES ('11111111-1111-4111-8111-111111111111', 'om28-fingerprint', 'safe title', 'api', 'critical', now(), now())`
    );
    await first.query(
      `INSERT INTO alert_rules
        (id, rule_name, minimum_severity, notification_channel, destination_reference)
       VALUES ('22222222-2222-4222-8222-222222222222', 'om28-rule', 'critical', 'zalo', 'platform_staff:uid-1')`
    );
    await first.query(
      `INSERT INTO alert_deliveries
        (id, issue_id, alert_rule_id, delivery_kind, notification_channel, dedup_key, metadata)
       VALUES ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111',
               '22222222-2222-4222-8222-222222222222', 'new', 'zalo', 'legacy-om28', '{}')`
    );
    const migration = opsMigrationManifest.find((entry) => entry.id === '0035_ops_alert_sender')!;
    await first.query(migration.sql);
    await first.query(
      "UPDATE alert_rules SET enabled = false WHERE id = '22222222-2222-4222-8222-222222222222'"
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([pool?.end(), first?.end(), second?.end()]);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }
  });

  it('quarantines pre-cutover rows and grants exactly one durable lease across connections', async () => {
    const legacy = await first.query(
      `SELECT dispatch_state, failure_code FROM alert_deliveries WHERE dedup_key = 'legacy-om28'`
    );
    expect(legacy.rows).toEqual([
      { dispatch_state: 'quarantined', failure_code: 'PRE_CUTOVER_UNVERIFIED' }
    ]);

    const now = new Date('2026-08-22T08:10:00.000Z');
    const leaseUntil = new Date(now.getTime() + 30_000);
    const firstStore = createPostgresAlertDeliveryStore(database(first));
    const secondStore = createPostgresAlertDeliveryStore(database(second));
    const [firstLease, secondLease] = await Promise.all([
      firstStore.acquireLease({ owner: 'ops_notifier_a', now, leaseUntil }),
      secondStore.acquireLease({ owner: 'ops_notifier_b', now, leaseUntil })
    ]);
    expect([firstLease, secondLease].filter(Boolean)).toHaveLength(1);
    const winnerStore = firstLease ? firstStore : secondStore;
    const winnerLease = firstLease ?? secondLease!;
    await winnerStore.releaseLease({ lease: winnerLease, releasedAt: now });

    const nextStore = firstLease ? secondStore : firstStore;
    const nextLease = await nextStore.acquireLease({
      owner: firstLease ? 'ops_notifier_b' : 'ops_notifier_a',
      now: new Date(now.getTime() + 1_000),
      leaseUntil: new Date(now.getTime() + 31_000)
    });
    expect(nextLease?.generation).toBe(winnerLease.generation + 1);
    if (nextLease)
      await nextStore.releaseLease({
        lease: nextLease,
        releasedAt: new Date(now.getTime() + 2_000)
      });
  });

  it('atomically seals the complete Platform recipient snapshot and deduplicates identities', async () => {
    const transitionId = '44444444-4444-4444-8444-444444444444';
    const issueId = '55555555-5555-4555-8555-555555555555';
    const occurrence = await first.query<{ occurredAt: Date }>(
      `INSERT INTO error_issues
        (id, fingerprint, title, error_code, source, severity, first_seen_at, last_seen_at, occurrence_count)
       VALUES ($1, 'om28-fanout-retry', 'safe fixture', 'FANOUT_RETRY', 'database', 'critical', now(), now(), 1)
       RETURNING first_seen_at AS "occurredAt"`,
      [issueId]
    );
    await first.query(
      `INSERT INTO error_issue_activity (id, issue_id, activity_type, occurred_at)
       VALUES ($1, $2, 'created', $3)`,
      [transitionId, issueId, occurrence.rows[0]!.occurredAt]
    );
    await first.query(
      `INSERT INTO alert_rules
        (id, rule_name, minimum_severity, notification_channel, destination_reference, created_at, updated_at)
       VALUES
        ('66666666-6666-4666-8666-666666666661', 'om28-fanout-zalo', 'critical', 'zalo', 'legacy-zalo-destination',
         now() - interval '1 hour', now() - interval '1 hour'),
        ('66666666-6666-4666-8666-666666666662', 'om28-fanout-email', 'critical', 'email', 'oncall@example.invalid',
         now() - interval '1 hour', now() - interval '1 hour')`
    );
    await first.query(`
      CREATE FUNCTION om28_fail_after_first_fanout() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.transition_id = '${transitionId}' AND EXISTS (
          SELECT 1 FROM alert_deliveries WHERE transition_id = NEW.transition_id
        ) THEN
          RAISE EXCEPTION 'injected fanout failure';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await first.query(`
      CREATE TRIGGER om28_fail_after_first_fanout
      BEFORE INSERT ON alert_deliveries
      FOR EACH ROW EXECUTE FUNCTION om28_fail_after_first_fanout()
    `);

    const database = createPoolDatabase(pool as never);
    const outbox = new PostgresAlertOutbox(database);
    const scheduler = new PostgresAlertScheduler({ database, outbox });
    await scheduler.schedule(new Date());
    await scheduler.schedule(new Date());
    const transitionRows = await first.query<{ id: string; metadata: Record<string, unknown> }>(
      'SELECT id, metadata FROM alert_dispatch_transitions WHERE transition_id = $1',
      [transitionId]
    );
    expect(transitionRows.rows).toHaveLength(1);
    expect(JSON.stringify(transitionRows.rows[0]?.metadata)).not.toContain(
      'legacy-zalo-destination'
    );
    expect(JSON.stringify(transitionRows.rows[0]?.metadata)).not.toContain(
      'oncall@example.invalid'
    );

    const store = createPostgresAlertDeliveryStore(database);
    const now = new Date();
    const lease = await store.acquireLease({
      owner: 'ops_notifier_snapshot',
      now,
      leaseUntil: new Date(now.getTime() + 30_000)
    });
    expect(lease).not.toBeNull();
    const claimed = await store.claimTransitions({ lease: lease!, now, limit: 10 });
    expect(claimed).toHaveLength(1);

    await expect(
      store.sealRecipients({
        transition: claimed[0]!,
        recipients: [
          { principalNs: 'platform_staff', principalId: 'auth-1', linkGeneration: 4 },
          { principalNs: 'platform_staff', principalId: 'auth-2', linkGeneration: 1 }
        ],
        lease: lease!,
        snapshotAt: now
      })
    ).rejects.toThrow('injected fanout failure');
    const afterFailure = await first.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM alert_deliveries WHERE transition_id = $1',
      [transitionId]
    );
    expect(afterFailure.rows[0]?.count).toBe('0');
    const parentAfterFailure = await first.query<{ dispatch_state: string }>(
      'SELECT dispatch_state FROM alert_dispatch_transitions WHERE id = $1',
      [claimed[0]!.id]
    );
    expect(parentAfterFailure.rows[0]?.dispatch_state).toBe('claimed');

    await first.query('DROP TRIGGER om28_fail_after_first_fanout ON alert_deliveries');
    await first.query('DROP FUNCTION om28_fail_after_first_fanout()');
    await first.query(
      `INSERT INTO alert_deliveries (
        id, issue_id, alert_rule_id, delivery_kind, notification_channel, transition_id,
        principal_ns, principal_id, link_generation, dispatch_state, attempt_count,
        requested_at, provider_message_id, metadata, dedup_key
      ) VALUES (
        '77777777-7777-4777-8777-777777777777', $1,
        '66666666-6666-4666-8666-666666666661', 'new', 'zalo', $2,
        'platform_staff', 'auth-stale', 3, 'retryable', 2, now(), 'receipt-retained', '{}', 'stale-identity'
      )`,
      [issueId, transitionId]
    );
    await store.sealRecipients({
      transition: claimed[0]!,
      recipients: [
        { principalNs: 'platform_staff', principalId: 'auth-1', linkGeneration: 4 },
        { principalNs: 'platform_staff', principalId: 'auth-2', linkGeneration: 1 }
      ],
      lease: lease!,
      snapshotAt: now
    });
    const recovered = await first.query<{
      principal_ns: string;
      principal_id: string;
      link_generation: number;
      dispatch_state: string;
      attempt_count: number;
      provider_message_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT principal_ns, principal_id, link_generation, dispatch_state, attempt_count,
              provider_message_id, metadata
       FROM alert_deliveries WHERE transition_id = $1 ORDER BY principal_id`,
      [transitionId]
    );
    expect(
      recovered.rows.map((row) => [
        row.principal_ns,
        row.principal_id,
        row.link_generation,
        row.dispatch_state
      ])
    ).toEqual([
      ['platform_staff', 'auth-1', 4, 'pending'],
      ['platform_staff', 'auth-2', 1, 'pending'],
      ['platform_staff', 'auth-stale', 3, 'superseded']
    ]);
    expect(recovered.rows[2]).toMatchObject({
      attempt_count: 2,
      provider_message_id: 'receipt-retained'
    });
    expect(JSON.stringify(recovered.rows)).not.toContain('legacy-zalo-destination');
    expect(JSON.stringify(recovered.rows)).not.toContain('recipientReference');
    await expect(
      first.query(
        `UPDATE alert_deliveries SET metadata = jsonb_build_object('recipientReference', 'fixture-destination')
         WHERE id = '33333333-3333-4333-8333-333333333333'`
      )
    ).rejects.toThrow('alert_deliveries_no_recipient_material_check');
    await expect(
      first.query(
        `UPDATE alert_deliveries SET metadata = jsonb_build_object('recipientCiphertext', 'fixture-ciphertext')
         WHERE id = '33333333-3333-4333-8333-333333333333'`
      )
    ).rejects.toThrow('alert_deliveries_no_recipient_material_check');
    await store.releaseLease({ lease: lease!, releasedAt: now });
  });

  it('alerts only what an enabled rule matches, from the rule change on, and ticks once', async () => {
    const database = createPoolDatabase(pool as never);
    const outbox = new PostgresAlertOutbox(database);
    const scheduler = new PostgresAlertScheduler({ database, outbox });
    await first.query('UPDATE alert_rules SET enabled = false');

    const addIssue = async (n: number, severity: string, ageMinutes: number) => {
      const id = `aaaaaaaa-0000-4000-8000-00000000000${n}`;
      await first.query(
        `INSERT INTO error_issues
          (id, fingerprint, title, error_code, source, severity, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'safe fixture', 'RULE_CASE', 'synthetic', $3,
                 now() - make_interval(mins => $4), now())`,
        [id, `rule-case-${n}`, severity, ageMinutes]
      );
      await first.query(
        `INSERT INTO error_issue_activity (id, issue_id, activity_type, occurred_at)
         VALUES ($1, $2, 'created', now() - make_interval(mins => $3))`,
        [`bbbbbbbb-0000-4000-8000-00000000000${n}`, id, ageMinutes]
      );
    };
    const sent = async () =>
      (
        await first.query<{ issue: string; kind: string }>(
          `SELECT right(issue_id::text, 1) AS issue, delivery_kind AS kind
             FROM alert_dispatch_transitions
            WHERE issue_id::text LIKE 'aaaaaaaa-%' ORDER BY 1, 2`
        )
      ).rows.map((row) => `${row.issue}:${row.kind}`);

    await first.query(
      "UPDATE alert_sender_watermark SET started_at = now() - interval '1 day' WHERE singleton = true"
    );
    await addIssue(1, 'critical', 60); // before the rule: backlog, never sent
    await scheduler.schedule(new Date());
    expect(await sent()).toEqual([]);

    await first.query(
      `INSERT INTO alert_rules
        (id, rule_name, minimum_severity, source, notification_channel, destination_reference,
         created_at, updated_at)
       VALUES ('cccccccc-0000-4000-8000-000000000001', 'rule-case', 'critical', 'synthetic', 'zalo',
               'platform_staff:all', now() - interval '30 minutes', now() - interval '30 minutes')`
    );
    await addIssue(2, 'high', 1); // below the rule severity
    await addIssue(3, 'critical', 20); // after the rule was enabled
    for (let poll = 0; poll < 3; poll += 1) await scheduler.schedule(new Date(Date.now() + poll * 1000));
    expect(await sent()).toEqual(['3:escalation', '3:new']);
  });
});
