import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { executeReadOnly, validatePlatformSqlRead } from './readExecution.js';
import type { DatabaseExplorerSchemaSnapshot } from '../../../../packages/contracts/src/databaseExplorer.js';
describe('executeReadOnly', () => {
  it('uses a bounded read-only cursor and transaction', async () => {
    const calls: string[] = [];
    const result = await executeReadOnly({
      sql: 'SELECT id FROM students',
      maxRows: 2,
      database: {
        query: async <T>(sql: string) => {
          calls.push(sql);
          return { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] as T[] };
        }
      }
    });
    expect(result).toEqual({
      rows: [{ id: 1 }, { id: 2 }],
      encodedBytes: Buffer.byteLength(JSON.stringify([{ id: 1 }, { id: 2 }]), 'utf8'),
      truncated: true
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        'BEGIN READ ONLY',
        "SET LOCAL statement_timeout = '30s'",
        'FETCH FORWARD 3 FROM ops_read_cursor',
        'ROLLBACK'
      ])
    );
    expect(calls).not.toContain('COMMIT');
  });

  it('limits Platform SQL references to approved non-PII snapshot columns', () => {
    const snapshot = {
      targetId: 'ops', targetLabel: 'Ops', checksum: 'a'.repeat(64), policyVersion: 'policy-1', edges: [],
      schemas: [{ name: 'public', relations: [{
        name: 'explorer_rows', kind: 'table', dataAvailable: true, columns: [
          { name: 'safe_value', selectable: true, classification: 'internal' },
          { name: 'pii_email', selectable: true, classification: 'pii' },
          { name: 'blocked_token', selectable: false, classification: 'blocked' }
        ]
      }] }]
    } as unknown as DatabaseExplorerSchemaSnapshot;
    const validate = (sql: string) => validatePlatformSqlRead({ sql, snapshot });

    expect(validate('select safe_value from public.explorer_rows')).toEqual({ allowed: true });
    expect(validate('select pii_email from public.explorer_rows')).toEqual({
      allowed: false, code: 'COLUMN_ACCESS_DENIED'
    });
    expect(validate('select blocked_token from public.explorer_rows')).toEqual({
      allowed: false, code: 'COLUMN_ACCESS_DENIED'
    });
    expect(validate('select * from public.explorer_rows')).toEqual({
      allowed: false, code: 'COLUMN_ACCESS_DENIED'
    });
    expect(validate('select pg_sleep(1) from public.explorer_rows')).toEqual({
      allowed: false, code: 'SQL_READ_ONLY_REQUIRED'
    });
    expect(validate('select safe_value from public.explorer_rows; select 1')).toEqual({
      allowed: false, code: 'SQL_READ_ONLY_REQUIRED'
    });
    const viewSnapshot = {
      ...snapshot,
      schemas: [{ ...snapshot.schemas[0]!, relations: [{ ...snapshot.schemas[0]!.relations[0]!, kind: 'view' }] }]
    } as unknown as DatabaseExplorerSchemaSnapshot;
    expect(validatePlatformSqlRead({ sql: 'select safe_value from public.explorer_rows', snapshot: viewSnapshot })).toEqual({
      allowed: false, code: 'SQL_READ_ONLY_REQUIRED'
    });
  });
});
