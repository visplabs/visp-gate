import { describe, expect, it } from 'vitest';
import {
  loadDrafts,
  quoteName,
  starterQuery,
  tableBlocked,
} from '../src/lib/workspace';
import type { SchemaTree } from '../src/api/types';
const column = (name: string) => ({
  name,
  data_type: 'text',
  nullable: true,
  is_primary_key: false,
});
type Kind = SchemaTree['schemas'][number]['tables'][number]['kind'];
const table = (name: string, columns: string[], kind: Kind = 'table') => ({
  name,
  kind,
  row_estimate: null,
  columns: columns.map(column),
});
const shop: SchemaTree = {
  schemas: [
    {
      name: 'public',
      tables: [
        table('customers', ['id', 'name', 'email', 'phone', 'created_at']),
        table('orders', ['id', 'customer_id', 'status']),
        table('payment_cards', ['id', 'last4']),
      ],
    },
  ],
};
const sql = (...args: Parameters<typeof starterQuery>) =>
  starterQuery(...args).sql;
describe('the starter query of a new console tab', () => {
  it('reads a few columns of the first table, ten rows at most', () => {
    expect(starterQuery(shop, [], 'postgres', 'public')).toEqual({
      sql: 'SELECT "id", "name", "email", "phone"\nFROM "public"."customers"\nLIMIT 10;',
    });
  });
  it('skips tables the policy blocks', () => {
    expect(sql(shop, ['customers'], 'postgres')).toContain(
      'FROM "public"."orders"',
    );
    expect(sql(shop, ['public.c*', 'ORDERS'], 'mysql')).toContain(
      'FROM `public`.`payment_cards`',
    );
  });
  it('is empty without a schema, so no query names a missing table', () => {
    expect(starterQuery(undefined, [], 'postgres')).toEqual({
      sql: '',
      missing: 'none',
    });
    expect(starterQuery({ schemas: [] }, [], 'postgres')).toEqual({
      sql: '',
      missing: 'none',
    });
    expect(
      starterQuery(
        { schemas: [{ name: 'public', tables: [table('empty', [])] }] },
        [],
        'postgres',
      ),
    ).toEqual({ sql: '', missing: 'none' });
  });
  it('says when the policy blocks every table', () => {
    expect(starterQuery(shop, ['public.*'], 'postgres')).toEqual({
      sql: '',
      missing: 'blocked',
    });
    expect(starterQuery(shop, ['*'], 'mysql')).toEqual({
      sql: '',
      missing: 'blocked',
    });
  });
  it('prefers the default schema, then base tables over views', () => {
    const tree: SchemaTree = {
      schemas: [
        { name: '_timescaledb_cache', tables: [table('cache_inval', ['id'])] },
        { name: 'analytics', tables: [table('daily', ['day'])] },
        {
          name: 'public',
          tables: [
            table('active_users', ['id'], 'view'),
            table('users', ['id', 'email']),
          ],
        },
      ],
    };
    expect(sql(tree, [], 'postgres', 'public')).toContain(
      'FROM "public"."users"',
    );
    // Without an eligible table there, any schema will do, tables first.
    expect(sql(tree, ['public.*'], 'postgres', 'public')).toContain(
      'FROM "_timescaledb_cache"."cache_inval"',
    );
    const views: SchemaTree = {
      schemas: [
        { name: 'shop', tables: [table('summary', ['n'], 'view')] },
        { name: 'other', tables: [table('items', ['id'])] },
      ],
    };
    // A view in the default schema still beats a table elsewhere.
    expect(sql(views, [], 'mysql', 'shop')).toContain('FROM `shop`.`summary`');
    expect(sql(views, [], 'mysql', 'elsewhere')).toContain(
      'FROM `other`.`items`',
    );
    const materialized: SchemaTree = {
      schemas: [
        {
          name: 'public',
          tables: [
            table('totals', ['n'], 'materialized_view'),
            table('events', ['id']),
          ],
        },
      ],
    };
    expect(sql(materialized, [], 'postgres', 'public')).toContain(
      'FROM "public"."events"',
    );
  });
  it('quotes every name, so a reserved word is never a syntax error', () => {
    // Words that an allow-list of "plain" names missed: each is reserved in
    // PostgreSQL or MySQL.
    const words = [
      'left',
      'right',
      'like',
      'for',
      'with',
      'any',
      'into',
      'do',
      'using',
      'interval',
      'condition',
      'option',
      'read',
      'usage',
      'change',
      'match',
      'keys',
    ];
    const tree: SchemaTree = {
      schemas: [{ name: 'select', tables: [table('order', words)] }],
    };
    expect(sql(tree, [], 'postgres')).toBe(
      'SELECT "left", "right", "like", "for"\nFROM "select"."order"\nLIMIT 10;',
    );
    expect(sql(tree, [], 'mysql')).toBe(
      'SELECT `left`, `right`, `like`, `for`\nFROM `select`.`order`\nLIMIT 10;',
    );
    for (const word of words) {
      expect(quoteName(word, 'postgres')).toBe(`"${word}"`);
      expect(quoteName(word, 'mysql')).toBe(`\`${word}\``);
    }
    const odd: SchemaTree = {
      schemas: [{ name: 'Sales', tables: [table('a"b`c', ['Created At'])] }],
    };
    expect(sql(odd, [], 'postgres')).toBe(
      'SELECT "Created At"\nFROM "Sales"."a""b`c"\nLIMIT 10;',
    );
    expect(sql(odd, [], 'mysql')).toBe(
      'SELECT `Created At`\nFROM `Sales`.`a"b``c`\nLIMIT 10;',
    );
  });
});
describe('a saved draft waiting for the starter', () => {
  it('keeps waiting only while it is empty and was marked', () => {
    const [waiting, emptied, typed] = loadDrafts(
      JSON.stringify([
        { id: 'a', name: 'A', sql: '', awaitingStarter: true },
        // Emptied by the person, or saved before the flag existed.
        { id: 'b', name: 'B', sql: '' },
        { id: 'c', name: 'C', sql: 'SELECT 1', awaitingStarter: true },
      ]),
    );
    expect(waiting?.awaitingStarter).toBe(true);
    expect(emptied?.awaitingStarter).toBeUndefined();
    expect(typed?.awaitingStarter).toBeUndefined();
    expect(
      loadDrafts('[{"id":"d","name":"D","sql":"","awaitingStarter":"yes"}]')[0]
        ?.awaitingStarter,
    ).toBeUndefined();
  });
});
describe('blocked table patterns', () => {
  it('match like the guard: table, schema.table and globs', () => {
    expect(tableBlocked('payment_cards', 'public', 'payment_cards')).toBe(true);
    expect(tableBlocked('secrets.*', 'secrets', 'keys')).toBe(true);
    expect(tableBlocked('secrets.*', 'public', 'keys')).toBe(false);
    expect(tableBlocked('*.audit_trail', 'ops', 'audit_trail')).toBe(true);
    expect(tableBlocked('db.public.users', 'public', 'users')).toBe(true);
    expect(tableBlocked('user', 'public', 'users')).toBe(false);
    expect(tableBlocked('order+', 'public', 'orderrr')).toBe(false);
  });
});
