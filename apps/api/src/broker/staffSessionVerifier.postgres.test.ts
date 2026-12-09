import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createStaffSessionVerifier } from './staffSessionVerifier.js';

// Real PostgreSQL, OM-12c. The Platform migration PM-A (OM-11) is not merged into this branch, so the test
// installs a stub `ops_bridge` schema with the exact signatures of 00-CONVENTIONS §E and queries it through
// the real verifier code as a non-superuser role holding only USAGE + EXECUTE.
const adminUrl = process.env.OM12C_TEST_ADMIN_URL;
const databaseName = process.env.OM12C_TEST_VERIFIER_DATABASE_NAME;
const VERIFIER_ROLE = 'orch_om12c_verifier';

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM12C_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om12c_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM12C_TEST_VERIFIER_DATABASE_NAME must match orch_om12c_*');
  }
}

describe.skipIf(!adminUrl)('staff session verifier (real PostgreSQL, stub ops_bridge)', () => {
  let admin: Client;
  let pool: Pool;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [VERIFIER_ROLE]);
    if (role.rowCount === 0) await admin.query(`CREATE ROLE ${VERIFIER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    const setup = new Client({ connectionString: url.toString() });
    await setup.connect();
    await setup.query(`
      CREATE SCHEMA ops_bridge;
      CREATE FUNCTION ops_bridge.verify_staff_session(p_sid text, p_sub text)
        RETURNS TABLE(active boolean, is_admin boolean, deadline timestamptz, must_change_password boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
          SELECT v.active, v.is_admin, v.deadline, v.must_change_password
          FROM (VALUES
            ('sess_admin','uid_abc123XYZ', true,  true,  '2026-12-10T00:00:00Z'::timestamptz, false),
            ('sess_office','uid_office',   true,  false, '2026-12-10T00:00:00Z'::timestamptz, false),
            ('sess_revoked','uid_abc123XYZ', false, true, '2026-12-10T00:00:00Z'::timestamptz, false),
            ('sess_pwd','uid_pwd',         true,  true,  '2026-12-10T00:00:00Z'::timestamptz, true)
          ) AS v(sid, sub, active, is_admin, deadline, must_change_password)
          WHERE v.sid = p_sid AND v.sub = p_sub $$;
      CREATE FUNCTION ops_bridge.read_system_gate(p_sid text)
        RETURNS TABLE(freeze boolean, maintenance_on boolean, maintenance_generation bigint, session_pass_valid boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
          SELECT false, true, 5000000000::bigint, p_sid = 'sess_admin' $$;
      REVOKE ALL ON FUNCTION ops_bridge.verify_staff_session(text, text) FROM PUBLIC;
      REVOKE ALL ON FUNCTION ops_bridge.read_system_gate(text) FROM PUBLIC;
      GRANT USAGE ON SCHEMA ops_bridge TO ${VERIFIER_ROLE};
      GRANT EXECUTE ON FUNCTION ops_bridge.verify_staff_session(text, text) TO ${VERIFIER_ROLE};
      GRANT EXECUTE ON FUNCTION ops_bridge.read_system_gate(text) TO ${VERIFIER_ROLE};
    `);
    await setup.end();
    pool = new Pool({ connectionString: url.toString(), max: 2, options: `-c role=${VERIFIER_ROLE}` });
    const who = await pool.query('SELECT rolsuper, current_user AS u FROM pg_roles WHERE rolname = current_user');
    expect(who.rows[0]).toMatchObject({ rolsuper: false });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${VERIFIER_ROLE}`);
    await admin?.end();
  });

  it('returns an active admin with its deadline', async () => {
    const verifier = createStaffSessionVerifier({ pool });
    expect(await verifier.verify('sess_admin', 'uid_abc123XYZ')).toEqual({
      active: true,
      isAdmin: true,
      deadline: new Date('2026-12-10T00:00:00Z'),
      mustChangePassword: false
    });
  });

  it('maps office, revoked and password-change sessions without throwing', async () => {
    const verifier = createStaffSessionVerifier({ pool });
    expect(await verifier.verify('sess_office', 'uid_office')).toMatchObject({ active: true, isAdmin: false });
    expect(await verifier.verify('sess_revoked', 'uid_abc123XYZ')).toMatchObject({ active: false });
    expect(await verifier.verify('sess_pwd', 'uid_pwd')).toMatchObject({ mustChangePassword: true });
  });

  it('sub mismatch or unknown session => null', async () => {
    const verifier = createStaffSessionVerifier({ pool });
    expect(await verifier.verify('sess_admin', 'uid_someone_else')).toBeNull();
    expect(await verifier.verify('sess_nope', 'uid_abc123XYZ')).toBeNull();
  });

  it('reads the system gate; bigint generation above 2^32 survives', async () => {
    const verifier = createStaffSessionVerifier({ pool });
    expect(await verifier.readSystemGate('sess_admin')).toEqual({
      freeze: false, maintenance_on: true, maintenance_generation: 5_000_000_000n, session_pass_valid: true
    });
    expect((await verifier.readSystemGate('sess_other')).session_pass_valid).toBe(false);
  });

  it('the verifier role cannot read tables, only EXECUTE the functions', async () => {
    await expect(pool.query('SELECT * FROM pg_catalog.pg_class LIMIT 0')).resolves.toBeTruthy();
    await expect(pool.query('CREATE TABLE public.x (a int)')).rejects.toThrow();
  });
});
