import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { opsMigrationManifest } from '../../../../packages/db/src/migrationManifest.js';
import { createPostgresAlertDeliveryStore } from './dispatchPending.js';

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
    await Promise.all([first.connect(), second.connect()]);
    for (const id of ['0001_ops_foundation', '0002_error_operations', '0009_alert_delivery_outbox']) {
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
  }, 120_000);

  afterAll(async () => {
    await Promise.all([first?.end(), second?.end()]);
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
      await nextStore.releaseLease({ lease: nextLease, releasedAt: new Date(now.getTime() + 2_000) });
  });
});
