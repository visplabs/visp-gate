import { describe, it, expect } from 'vitest';
import { analyzeDemo } from '../src/api/mock-guard';
import { defaultPolicy } from '../src/api/fixtures';
import { isCidr } from '../src/lib/utils';
describe('demo SQL guard boundaries', () => {
  const policy = defaultPolicy('staging');
  it('does not treat a literal WHERE as a write predicate', () => {
    expect(
      analyzeDemo("UPDATE users SET name = 'WHERE id = 1'", policy).verdict,
    ).toBe('deny');
  });
  it('does not find SQL keywords or LIMITs inside strings', () => {
    expect(
      analyzeDemo("SELECT 'delete LIMIT 1; WHERE' FROM users", policy),
    ).toMatchObject({
      verdict: 'allow',
      rewritten_sql: expect.stringContaining('LIMIT 5001'),
    });
  });
  it('caps an excessive explicit limit', () => {
    expect(
      analyzeDemo('SELECT * FROM users LIMIT 999999', policy).rewritten_sql,
    ).toContain('LIMIT 5001');
  });
  it('blocks protected tables', () => {
    expect(analyzeDemo('SELECT * FROM secrets.tokens', policy).verdict).toBe(
      'deny',
    );
  });
});
describe('CIDR validation', () => {
  it.each([
    '10.0.0.0/8',
    '0.0.0.0/0',
    '127.0.0.1/32',
    '::1/128',
    '2001:db8::/32',
    '2001:db8:1:2:3:4:5:6/64',
  ])('accepts %s', (value) => expect(isCidr(value)).toBe(true));
  it.each([
    '10.0.0.256/8',
    '10.0.0.1/33',
    '10.0.0/8',
    '::1/129',
    '2001:::1/32',
    ':1:2:3:4:5:6:7:8/64',
    '2001::db8::/32',
    '2001:db8::/x',
  ])('rejects %s', (value) => expect(isCidr(value)).toBe(false));
});

// The tables a statement names, as the server lists them: what the console
// checks against the schema (I1 E03). A word FROM that is not a statement's
// FROM, a CTE at any depth and SQL inside a string name no table.
describe('demo guard: the tables a statement names', () => {
  const policy = defaultPolicy('staging');
  const tables = (sql: string, engine: 'postgres' | 'mysql' = 'postgres') =>
    analyzeDemo(sql, policy, engine).statements[0]?.tables;
  it('FROM inside extract, substring and trim is not a table', () => {
    expect(tables('SELECT extract(year FROM created_at) FROM users')).toEqual([
      'users',
    ]);
    expect(
      tables('SELECT substring(name FROM 1 FOR 3) FROM customers'),
    ).toEqual(['customers']);
    expect(tables('SELECT trim(both FROM name) FROM customers')).toEqual([
      'customers',
    ]);
  });
  it('IS [NOT] DISTINCT FROM is not a table', () => {
    expect(
      tables('SELECT id FROM users WHERE name IS DISTINCT FROM email'),
    ).toEqual(['users']);
    expect(
      tables('SELECT id FROM users WHERE name IS NOT DISTINCT FROM email'),
    ).toEqual(['users']);
  });
  it('a CTE inside a subquery is not a table', () => {
    expect(
      tables(
        'SELECT * FROM (WITH recent AS (SELECT * FROM orders) SELECT * FROM recent) r',
      ),
    ).toEqual(['orders']);
  });
  it('a FROM inside a string or a comment is not a table', () => {
    expect(
      tables("SELECT 'from nosuch' AS note FROM users -- from other\n"),
    ).toEqual(['users']);
    expect(tables('SELECT 1 /* join ghost */ FROM users')).toEqual(['users']);
    expect(tables('SELECT 1 FROM /* main */ users')).toEqual(['users']);
  });
  it('ON CONFLICT … DO UPDATE SET is not a table', () => {
    expect(
      tables(
        "INSERT INTO users (id, name) VALUES (1, 'a') ON CONFLICT (id) DO UPDATE SET name = excluded.name",
      ),
    ).toEqual(['users']);
  });
  it('still finds the tables of joins, subqueries, writes and schemas', () => {
    expect(
      tables(
        'SELECT * FROM public.users u JOIN "Sales"."Orders" o ON o.user_id = u.id WHERE u.id IN (SELECT user_id FROM payments)',
      ),
    ).toEqual(['public.users', 'sales.orders', 'payments']);
    expect(tables("UPDATE users SET name = 'x' WHERE id = 1")).toEqual([
      'users',
    ]);
    expect(tables('DELETE FROM sessions WHERE id = 1')).toEqual(['sessions']);
    expect(
      tables('WITH a AS (SELECT * FROM orders) SELECT * FROM a', 'mysql'),
    ).toEqual(['orders']);
    expect(tables('SELECT * FROM generate_series(1, 3)')).toEqual([]);
  });
  // As the server's guard (crates/vda-guard/tests/safety.rs): SHOW … FROM
  // names its table, so a blocked one is refused.
  it('SHOW COLUMNS and SHOW INDEX FROM name their table (MySQL)', () => {
    expect(tables('SHOW COLUMNS FROM secrets.api_keys', 'mysql')).toEqual([
      'secrets.api_keys',
    ]);
    expect(tables('show index from secrets.api_keys', 'mysql')).toEqual([
      'secrets.api_keys',
    ]);
    expect(
      analyzeDemo('SHOW COLUMNS FROM secrets.api_keys', policy, 'mysql')
        .verdict,
    ).toBe('deny');
  });
});
