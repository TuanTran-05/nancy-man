// Narrow reads of Platform staff sessions through ops_bridge.* SECURITY DEFINER functions (OM-11, OM-12c).
// The pool connects as role ops_broker_verifier (USAGE on schema ops_bridge + EXECUTE only).
import pg from 'pg';

import type {
  ReadSystemGate,
  StaffCookieVerification,
  StaffSessionVerification
} from './platformAuthorizer.js';

export const STAFF_SESSION_POOL_MAX = 2;
export const STAFF_SESSION_QUERY_TIMEOUT_MS = 1500;

export type VerifierQueryable = {
  query(sql: string, parameters?: unknown[]): Promise<{ rows: unknown[] }>;
};

export type StaffSessionVerifier = {
  verify(sid: string, sub: string): Promise<StaffSessionVerification | null>;
  verifyCookie(tokenHash: string): Promise<StaffCookieVerification | null>;
  readSystemGate: ReadSystemGate;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error('ops_bridge returned a non-row value');
  return value as Record<string, unknown>;
}

function asBoolean(value: unknown, column: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`ops_bridge column ${column} is not boolean`);
  return value;
}

function asDate(value: unknown, column: string): Date {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) throw new Error(`ops_bridge column ${column} is not a timestamp`);
  return date;
}

function asString(value: unknown, column: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`ops_bridge column ${column} is not a non-empty string`);
  }
  return value;
}

export function createStaffSessionVerifier(input: { pool: VerifierQueryable }): StaffSessionVerifier {
  return {
    async verifyCookie(tokenHash) {
      const result = await input.pool.query(
        'SELECT sub, sid, active, is_admin, deadline, must_change_password FROM ops_bridge.verify_staff_cookie($1)',
        [tokenHash]
      );
      if (result.rows.length === 0) return null;
      const row = asRecord(result.rows[0]);
      return {
        authUid: asString(row.sub, 'sub'),
        sid: asString(row.sid, 'sid'),
        active: asBoolean(row.active, 'active'),
        isAdmin: asBoolean(row.is_admin, 'is_admin'),
        deadline: asDate(row.deadline, 'deadline'),
        mustChangePassword: asBoolean(row.must_change_password, 'must_change_password')
      };
    },
    async verify(sid, sub) {
      const result = await input.pool.query(
        'SELECT active, is_admin, deadline, must_change_password FROM ops_bridge.verify_staff_session($1, $2)',
        [sid, sub]
      );
      if (result.rows.length === 0) return null;
      const row = asRecord(result.rows[0]);
      return {
        active: asBoolean(row.active, 'active'),
        isAdmin: asBoolean(row.is_admin, 'is_admin'),
        deadline: asDate(row.deadline, 'deadline'),
        mustChangePassword: asBoolean(row.must_change_password, 'must_change_password')
      };
    },
    async readSystemGate(sid) {
      const result = await input.pool.query(
        'SELECT "freeze", maintenance_on, maintenance_generation, session_pass_valid FROM ops_bridge.read_system_gate($1)',
        [sid]
      );
      if (result.rows.length === 0) throw new Error('ops_bridge.read_system_gate returned no row');
      const row = asRecord(result.rows[0]);
      const generation = row.maintenance_generation;
      if (typeof generation !== 'string' && typeof generation !== 'number' && typeof generation !== 'bigint') {
        throw new Error('ops_bridge column maintenance_generation is not an integer');
      }
      return {
        freeze: asBoolean(row.freeze, 'freeze'),
        maintenance_on: asBoolean(row.maintenance_on, 'maintenance_on'),
        maintenance_generation: BigInt(generation),
        session_pass_valid: asBoolean(row.session_pass_valid, 'session_pass_valid')
      };
    }
  };
}

/** Pool to the Platform database for the verifier role only. The DSN comes from a secret reference, never argv. */
export function createStaffSessionPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: STAFF_SESSION_POOL_MAX,
    statement_timeout: STAFF_SESSION_QUERY_TIMEOUT_MS,
    query_timeout: STAFF_SESSION_QUERY_TIMEOUT_MS,
    connectionTimeoutMillis: STAFF_SESSION_QUERY_TIMEOUT_MS,
    application_name: 'edutrack-ops-broker-verifier'
  });
}
