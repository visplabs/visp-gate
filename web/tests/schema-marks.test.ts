// E03: what the policy does to a column or a table of the schema, and the
// names a statement uses that are not in the schema as loaded.
import { describe, expect, it } from 'vitest';
import type { Analysis, SchemaTree } from '../src/api/types';
import {
  columnMasked,
  tableBlockedBy,
  unknownTables,
} from '../src/lib/schema-marks';

const col = (name: string) => ({
  name,
  data_type: 'text',
  nullable: true,
  is_primary_key: false,
});
const schema: SchemaTree = {
  schemas: [
    {
      name: 'public',
      tables: [
        {
          name: 'users',
          kind: 'table',
          row_estimate: 1,
          columns: [col('id'), col('email'), col('ssn'), col('password_hash')],
        },
        {
          name: 'Orders',
          kind: 'table',
          row_estimate: 1,
          columns: [col('id')],
        },
      ],
    },
    {
      name: 'analytics',
      tables: [
        {
          name: 'daily',
          kind: 'view',
          row_estimate: null,
          columns: [col('ssn')],
        },
      ],
    },
  ],
};
const analysis = (
  tables: string[],
  kind: Analysis['statements'][number]['kind'] = 'select',
): Analysis => ({
  verdict: 'allow',
  risk: 'low',
  rewritten_sql: null,
  issues: [],
  statements: [
    {
      kind,
      sql: '',
      tables,
      functions: [],
      risk: 'low',
      issues: [],
      has_where: false,
      has_limit: false,
    },
  ],
});

describe('E03 masked columns, as the gateway matches them', () => {
  const patterns = ['email', '*.password*', 'users.ssn', 'ph?ne'];
  it('an unqualified pattern masks the column in every table', () => {
    expect(columnMasked(patterns, 'public', 'users', 'email')).toBe(true);
    expect(columnMasked(patterns, 'public', 'users', 'EMAIL')).toBe(true);
  });
  it('a qualified pattern masks it only in the tables it names', () => {
    expect(columnMasked(patterns, 'public', 'users', 'ssn')).toBe(true);
    expect(columnMasked(patterns, 'analytics', 'daily', 'ssn')).toBe(false);
    expect(columnMasked(['public.users.ssn'], 'public', 'users', 'ssn')).toBe(
      true,
    );
    expect(columnMasked(['crm.users.ssn'], 'public', 'users', 'ssn')).toBe(
      false,
    );
  });
  it('globs: * any run, ? one character in the column part', () => {
    expect(columnMasked(patterns, 'public', 'users', 'password_hash')).toBe(
      true,
    );
    expect(columnMasked(patterns, 'public', 'users', 'phone')).toBe(true);
    expect(columnMasked(patterns, 'public', 'users', 'id')).toBe(false);
  });
});

describe('E03 blocked tables', () => {
  it('matches table, schema.table, schema.* and *.table', () => {
    expect(tableBlockedBy(['users'], 'public', 'users')).toBe(true);
    expect(tableBlockedBy(['analytics.*'], 'analytics', 'daily')).toBe(true);
    expect(tableBlockedBy(['analytics.*'], 'public', 'users')).toBe(false);
    expect(tableBlockedBy(['*.orders'], 'public', 'Orders')).toBe(true);
    expect(tableBlockedBy([], 'public', 'users')).toBe(false);
  });
});

describe('E03 names not in the schema as loaded', () => {
  const unknown = (
    tables: string[],
    engine: 'postgres' | 'mysql' = 'postgres',
  ) => unknownTables(analysis(tables), schema, engine);
  it('names a table that no schema has', () => {
    expect(unknown(['nosuch'])).toEqual(['nosuch']);
    expect(unknown(['public.nosuch'])).toEqual(['public.nosuch']);
    expect(unknown(['analytics.users'])).toEqual(['analytics.users']);
  });
  it('finds tables in any schema, in any case (quoted names come lower-cased)', () => {
    expect(unknown(['users', 'orders', 'public.orders', 'daily'])).toEqual([]);
  });
  it('says nothing about a schema it did not load, or a system catalog', () => {
    expect(unknown(['other_db.t'])).toEqual([]);
    expect(unknown(['information_schema.tables'])).toEqual([]);
    expect(unknown(['pg_stat_activity'])).toEqual([]);
    expect(unknown(['dual'], 'mysql')).toEqual([]);
  });
  it('says nothing when the schema has not loaded', () => {
    expect(unknownTables(analysis(['nosuch']), undefined, 'postgres')).toEqual(
      [],
    );
  });
  it('says nothing when the schema may be cut at the server limit', () => {
    const big: SchemaTree = {
      schemas: [
        {
          name: 'public',
          tables: Array.from({ length: 5000 }, (_, i) => ({
            name: `t${i}`,
            kind: 'table' as const,
            row_estimate: 1,
            columns: [],
          })),
        },
      ],
    };
    expect(unknownTables(analysis(['nosuch']), big, 'postgres')).toEqual([]);
  });
  it('says nothing about a script that changes the schema', () => {
    expect(
      unknownTables(analysis(['new_table'], 'ddl'), schema, 'postgres'),
    ).toEqual([]);
  });
  it('names each table once', () => {
    expect(unknown(['nosuch', 'NoSuch', 'nosuch'])).toEqual(['nosuch']);
  });
  it('reads an older answer without tables as nothing to say', () => {
    const old = analysis([]);
    delete (old.statements[0] as { tables?: string[] }).tables;
    expect(unknownTables(old, schema, 'postgres')).toEqual([]);
  });
});
