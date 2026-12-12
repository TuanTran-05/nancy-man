import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

import { classifyReadOnlySql } from './readClassification.js';
import { encodeBoundedRows } from './resultEncoding.js';
import { parse } from 'pgsql-ast-parser';
import type { DatabaseExplorerSchemaSnapshot } from '../../../../packages/contracts/src/databaseExplorer.js';

type Database = { query: <T>(sql: string) => Promise<{ rows: T[] }> };
export async function executeReadOnly(input: {
  sql: string;
  database: Database;
  maxRows?: number;
  maxBytes?: number;
  fixedSearchPath?: boolean;
}): Promise<{ rows: unknown[]; encodedBytes: number; truncated: boolean }> {
  const classification = classifyReadOnlySql(input.sql);
  if (!classification.allowed) throw new Error(classification.code);
  return executeCursorReadOnly(input);
}

async function executeCursorReadOnly(input: {
  sql: string;
  database: Database;
  maxRows?: number;
  maxBytes?: number;
  fixedSearchPath?: boolean;
}): Promise<{ rows: unknown[]; encodedBytes: number; truncated: boolean }> {
  const maxRows = Math.min(Math.max(input.maxRows ?? 500, 1), 500);
  const maxBytes = Math.min(Math.max(input.maxBytes ?? 10 * 1024 * 1024, 2), 10 * 1024 * 1024);
  const statement = input.sql.replace(/;\s*$/, '').trim();
  await input.database.query('BEGIN READ ONLY');
  try {
    await input.database.query("SET LOCAL statement_timeout = '30s'");
    await input.database.query("SET LOCAL lock_timeout = '3s'");
    if (input.fixedSearchPath) {
      await input.database.query('SET LOCAL search_path = pg_catalog, public');
    }
    await input.database.query(`DECLARE ops_read_cursor NO SCROLL CURSOR FOR ${statement}`);
    const { rows } = await input.database.query<unknown>(
      `FETCH FORWARD ${maxRows + 1} FROM ops_read_cursor`
    );
    await input.database.query('CLOSE ops_read_cursor');
    await input.database.query('ROLLBACK');
    const encoded = encodeBoundedRows({ rows: rows.slice(0, maxRows), maxBytes });
    return {
      ...encoded,
      truncated: encoded.truncated || rows.length > maxRows
    };
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'database',
      status: 500,
      errorMode: 'code-only'
    });
    await input.database.query('ROLLBACK');
    throw error;
  }
}

type SqlNode = { type?: unknown; [key: string]: unknown };

function collectSqlNodes(value: unknown, nodes: SqlNode[] = []): SqlNode[] {
  if (!value || typeof value !== 'object') return nodes;
  if (Array.isArray(value)) {
    for (const item of value) collectSqlNodes(item, nodes);
    return nodes;
  }
  const node = value as SqlNode;
  nodes.push(node);
  for (const child of Object.values(node)) collectSqlNodes(child, nodes);
  return nodes;
}

/** Restrict staff SQL to a single relation and explicitly policy-approved columns. */
export function validatePlatformSqlRead(input: {
  sql: string;
  snapshot: DatabaseExplorerSchemaSnapshot;
}): { allowed: true } | { allowed: false; code: 'SQL_READ_ONLY_REQUIRED' | 'COLUMN_ACCESS_DENIED' } {
  let statements: unknown[];
  try {
    statements = parse(input.sql);
  } catch {
    return { allowed: false, code: 'SQL_READ_ONLY_REQUIRED' };
  }
  const statement = statements.length === 1 ? statements[0] as SqlNode | undefined : undefined;
  if (!statement || statement.type !== 'select' || !Array.isArray(statement.columns) || 'into' in statement || 'for' in statement) {
    return { allowed: false, code: 'SQL_READ_ONLY_REQUIRED' };
  }
  const from = statement.from;
  if (from !== undefined && (!Array.isArray(from) || from.length !== 1)) {
    return { allowed: false, code: 'SQL_READ_ONLY_REQUIRED' };
  }
  const table = Array.isArray(from) ? (from[0] as SqlNode | undefined) : undefined;
  if (table && table.type !== 'table') return { allowed: false, code: 'SQL_READ_ONLY_REQUIRED' };
  const name = table?.name as { name?: unknown; schema?: unknown; alias?: unknown } | undefined;
  const relationName = typeof name?.name === 'string' ? name.name : undefined;
  const schemaName = typeof name?.schema === 'string' ? name.schema : 'public';
  const relation = relationName
    ? input.snapshot.schemas.find((schema) => schema.name === schemaName)?.relations.find((row) => row.name === relationName)
    : undefined;
  if (table && (!relation || !relation.dataAvailable)) {
    return { allowed: false, code: 'COLUMN_ACCESS_DENIED' };
  }
  if (relation && relation.kind !== 'table' && relation.kind !== 'partitioned_table') {
    // A view can hide volatile functions or joins from the submitted AST; only base tables are in scope.
    return { allowed: false, code: 'SQL_READ_ONLY_REQUIRED' };
  }
  const nodes = collectSqlNodes(statement);
  if (nodes.filter((node) => node.type === 'select').length !== 1 || nodes.some((node) => node.type === 'call')) {
    return { allowed: false, code: 'SQL_READ_ONLY_REQUIRED' };
  }
  const columns = relation?.columns ?? [];
  const protectedColumns = columns.some(
    (column) => !column.selectable || (column.classification !== 'public' && column.classification !== 'internal')
  );
  const refs = nodes.filter((node) => node.type === 'ref');
  for (const reference of refs) {
    const refName = reference.name;
    if (refName === '*') {
      if (protectedColumns) return { allowed: false, code: 'COLUMN_ACCESS_DENIED' };
      continue;
    }
    if (typeof refName !== 'string' || !relation) return { allowed: false, code: 'COLUMN_ACCESS_DENIED' };
    const qualifier = reference.table as { name?: unknown } | undefined;
    if (qualifier && qualifier.name !== name?.alias && qualifier.name !== relationName) {
      return { allowed: false, code: 'COLUMN_ACCESS_DENIED' };
    }
    if (qualifier && 'schema' in qualifier && qualifier.schema !== schemaName) {
      return { allowed: false, code: 'COLUMN_ACCESS_DENIED' };
    }
    const column = columns.find((candidate) => candidate.name === refName);
    if (!column || !column.selectable || (column.classification !== 'public' && column.classification !== 'internal')) {
      return { allowed: false, code: 'COLUMN_ACCESS_DENIED' };
    }
  }
  return { allowed: true };
}

export async function executePlatformSqlRead(input: {
  sql: string;
  snapshot: DatabaseExplorerSchemaSnapshot;
  database: Database;
}): Promise<{ rows: unknown[]; encodedBytes: number; truncated: boolean }> {
  const policy = validatePlatformSqlRead(input);
  if (!policy.allowed) throw Object.assign(new Error(policy.code), { code: policy.code });
  return executeCursorReadOnly({ sql: input.sql, database: input.database, maxRows: 500, maxBytes: 10 * 1024 * 1024, fixedSearchPath: true });
}
