// E20: Format only changes line breaks and indentation. It may reshape the
// whitespace that is already between two pieces of the SQL (into one space,
// or a line break and indentation); it never adds a gap, never removes one,
// and never changes any other character. Strings, quoted names, comments
// and dollar-quoted bodies stay byte for byte.
import { describe, expect, it } from 'vitest';
import {
  formatSql,
  formatUnavailable,
  onlyLayoutChanged,
  reshape,
} from '../src/lib/sql-format';

type Engine = 'postgres' | 'mysql';
const pg = (sql: string) => formatSql(sql, 'postgres');
/** The pieces between whitespace: what Format must leave as they are. */
const pieces = (sql: string) => sql.split(/[ \t\n\r\f\v]+/).filter(Boolean);

describe('E20 Format', () => {
  const cases: [string, Engine, string, string][] = [
    [
      'a short statement stays on one line',
      'postgres',
      'select id, name from users where id = 1',
      'select id, name from users where id = 1',
    ],
    [
      'a long statement puts each short clause on its own line',
      'postgres',
      'select id, name, email, created_at, updated_at from public.users where id = 1 order by created_at desc limit 10;',
      'select id, name, email, created_at, updated_at\nfrom public.users\nwhere id = 1\norder by created_at desc\nlimit 10;',
    ],
    [
      'a clause longer than a line is laid out one item per line',
      'postgres',
      'select customer_identifier, account_reference_number, billing_postal_code, shipping_country_code from accounts',
      'select\n  customer_identifier,\n  account_reference_number,\n  billing_postal_code,\n  shipping_country_code\nfrom accounts',
    ],
    [
      'lines typed apart are joined when they fit',
      'postgres',
      'select id,\n       name\n  from users\n where id = 1',
      'select id, name from users where id = 1',
    ],
    [
      'quoted names keep their quotes and case (PostgreSQL)',
      'postgres',
      'select "Id", "select" from "Public"."Users" where "Id" = 1',
      'select "Id", "select" from "Public"."Users" where "Id" = 1',
    ],
    [
      'strings are untouched',
      'postgres',
      "select 'select  from   where' as s from t",
      "select 'select  from   where' as s from t",
    ],
    [
      'capitals stay capitals and small letters stay small',
      'postgres',
      'SELECT Id, count(*) FROM Orders Where x=1 group by Id',
      'SELECT Id, count(*) FROM Orders Where x=1 group by Id',
    ],
    // No gap is added: `x=-1`, `a=1` and `count (a)` stay as typed.
    [
      'x=-1 stays as typed',
      'postgres',
      'select id from t where x=-1',
      'select id from t where x=-1',
    ],
    [
      'a gap stays one space where it was typed',
      'postgres',
      'select id  from   t where  y != -2',
      'select id from t where y != -2',
    ],
    [
      'the same on PostgreSQL is laid out (it does not name columns by text)',
      'postgres',
      'select a*  - 1 , a +b ,  -a from rv3_t',
      'select a* - 1 , a +b , -a from rv3_t',
    ],
    // r2 finding 7: `count (a)` may be a table and its columns.
    [
      'a space between a name and its bracket stays',
      'postgres',
      'insert into count (a) values (1)',
      'insert into count (a) values (1)',
    ],
    [
      'a call keeps its bracket against its name',
      'postgres',
      'select count(*), max (id) from t',
      'select count(*), max (id) from t',
    ],
    [
      'a string prefix stays against its string',
      'postgres',
      "select N'abc', E'a\\'b', U&'x', date'2020-01-01'",
      "select N'abc', E'a\\'b', U&'x', date'2020-01-01'",
    ],
    // r3 finding 3: a continued E'' string escapes with a backslash too.
    [
      'a nested block comment is one comment (PostgreSQL)',
      'postgres',
      'select /* a /* b */ c */ 1',
      'select\n  /* a /* b */ c */\n  1',
    ],
    [
      'a dollar-quoted body is untouched',
      'postgres',
      'select $$ a\n  select  b $$ as s from t',
      'select\n  $$ a\n  select  b $$ as s\nfrom t',
    ],
  ];
  for (const [name, engine, input, expected] of cases)
    it(name, () => {
      expect(formatSql(input, engine)).toBe(expected);
    });

  it('keeps a comment where it is and never joins the line after it', () => {
    const out = pg('select id, -- the key\n name from users where id = 1');
    expect(out).toContain('-- the key\n');
    expect(out).toContain('from users');
  });
  it('keeps a block comment untouched, also an indented one', () => {
    // A line that holds a comment keeps its line breaks.
    expect(pg('select /* keep   this */ id from t')).toBe(
      'select\n  /* keep   this */\n  id\nfrom t',
    );
    expect(pg('/* one\n   two */\nselect 1')).toBe(
      '/* one\n   two */\nselect 1',
    );
  });
  it('keeps the line break between two strings (PostgreSQL joins them only across one)', () => {
    expect(pg("select 'foo'\n'bar'")).toBe("select 'foo'\n'bar'");
    expect(pg("select 'foo'\n-- note\n'bar'")).toMatch(
      /'foo'\n\s*-- note\n\s*'bar'/,
    );
  });
  it('gives the same text when run again, also after a block comment', () => {
    // r3 finding 8: one pass of the layout moved again on the second.
    const once = pg('select 1; /* c */ se lect 2');
    expect(pg(once)).toBe(once);
  });
  it('formats each statement of a script on its own', () => {
    expect(pg('select 1; select id from t where id = 2;')).toBe(
      'select 1;\n\nselect id from t where id = 2;',
    );
  });
  it('keeps a no-break space: it is part of a name, not whitespace', () => {
    // The library reads it as a space and drops it: nothing changes.
    expect(() => pg('select\u00a01')).toThrow();
    expect(reshape('\u00a0select 1 ', '\u00a0select\n  1', 'postgres')).toBe(
      '\u00a0select\n  1 ',
    );
  });
  it('keeps the spaces inside a nested comment (PostgreSQL)', () => {
    expect(pg('select /* a /* b */ c   d */ 1')).toContain('c   d */');
  });
  it('reads a$b$ as one name, not a dollar quote', () => {
    expect(pg('select a$b$ -- x $b$\nfrom t')).toBe(
      'select a$b$ -- x $b$\nfrom t',
    );
  });
  it('leaves SQL it is not sure how the engine reads as it is', () => {
    // r3 finding 3: a continued E'' string escapes with a backslash too;
    // the library reads it otherwise, so nothing changes.
    expect(() => pg("select E'x'\n'isn\\'t   it' /* ' */")).toThrow();
    // r3 finding 2: DEL after `--`.
    expect(() => pg('select 1 --\u007f x\nfrom t')).toThrow();
    // A vertical tab, a lone carriage return, another control character.
    expect(() => pg('select 1\vfrom t')).toThrow();
    expect(() => pg("select 'a'\r'b'")).toThrow();
    expect(() => pg('select 1\u0001')).toThrow();
  });
  it('formats PostgreSQL only: on MySQL it changes nothing and says why', () => {
    expect(formatUnavailable('postgres')).toBeUndefined();
    const why =
      'Format is not available on MySQL yet. It works on PostgreSQL only.';
    expect(formatUnavailable('mysql')).toBe(why);
    // r4 A and B: what the MySQL rules got wrong is not formatted at all.
    for (const sql of [
      'select id,\n  name from t',
      'select m.order  +  1, m.price*  2 from r4_menu m',
      'select id,\ndelimiter from t',
    ])
      expect(() => formatSql(sql, 'mysql')).toThrow(why);
    // Nor is any other engine.
    expect(() => formatSql('select 1', 'oracle' as unknown as Engine)).toThrow(
      'Format works on PostgreSQL only.',
    );
  });
  it('formats a PostgreSQL column named delimiter at a line start', () => {
    expect(pg('select id,\ndelimiter from t')).toBe(
      'select id, delimiter from t',
    );
  });
  it('throws on SQL it cannot read, so the console can say so', () => {
    // It says why, not the formatter's own parse error.
    expect(() => pg('select "unterminated from t')).toThrow(
      'This SQL has an unclosed quote.',
    );
    expect(() => pg('select 1 /* open')).toThrow(
      'This SQL has an unclosed comment.',
    );
    expect(() => pg("select 'open")).toThrow('This SQL has an unclosed quote.');
    expect(() => pg('select $$ open')).toThrow(
      'This SQL has an unclosed dollar quote.',
    );
  });

  // The layout on its own: each gap typed becomes one space or a line
  // break and indentation; where none was typed, none is written.
  const layouts: [string, Engine, string, string, string][] = [
    ['a gap is not added', 'mysql', 'select a=1', 'select a = 1', 'select a=1'],
    [
      'a gap is not removed',
      'mysql',
      'insert into count (a)',
      'insert into count(a)',
      'insert into count (a)',
    ],
    [
      'a gap becomes a line break and indentation',
      'postgres',
      'select a from t',
      'select a\n  from t',
      'select a\n  from t',
    ],
    [
      'a line comment keeps its line break',
      'postgres',
      'select a -- c\nfrom t',
      'select a -- c from t',
      'select a -- c\nfrom t',
    ],
    [
      'two strings keep the line break between them',
      'postgres',
      "select 'a'\n'b'",
      "select 'a' 'b'",
      "select 'a'\n'b'",
    ],
    [
      'two strings get no line break between them',
      'postgres',
      "select 'a' 'b'",
      "select 'a'\n'b'",
      "select 'a' 'b'",
    ],
    ['!! stays together', 'mysql', 'select !!a', 'select ! ! a', 'select !!a'],
  ];
  for (const [name, engine, typed, written, kept] of layouts)
    it(`layout: ${name}`, () => {
      expect(reshape(typed, written, engine)).toBe(kept);
    });
  it('layout: refuses a layout that changes anything but whitespace', () => {
    expect(() =>
      reshape("select 'a  b'", "select 'a b'", 'postgres'),
    ).toThrow();
    expect(() => reshape('select Id', 'select ID', 'mysql')).toThrow();
  });

  // The check before the editor text is replaced, on its own.
  const checks: [string, Engine, string, string, boolean][] = [
    [
      'a gap reshaped',
      'postgres',
      'select a  from t',
      'select a\nfrom t',
      true,
    ],
    ['a gap added', 'postgres', 'select a=1', 'select a = 1', false],
    ['a gap removed', 'mysql', 'count (a)', 'count(a)', false],
    ['a letter changed', 'mysql', 'select Id', 'select ID', false],
    ['inside a string', 'postgres', "select 'a  b'", "select 'a\nb'", false],
    [
      'inside a comment',
      'postgres',
      'select /* a  b */ 1',
      'select /* a b */ 1',
      false,
    ],
    [
      'a line comment joined',
      'postgres',
      'select 1 -- c\nfrom t',
      'select 1 -- c from t',
      false,
    ],
    [
      'two strings joined',
      'postgres',
      "select 'a'\n'b'",
      "select 'a' 'b'",
      false,
    ],
  ];
  for (const [name, engine, typed, written, ok] of checks)
    it(`check: ${name}`, () => {
      expect(onlyLayoutChanged(typed, written, engine)).toBe(ok);
    });

  // Each took 5 seconds or more when a regular expression looked for the
  // whitespace at the end; a walk back takes a few milliseconds.
  const long = ' '.repeat(100_000);
  const slow: [string, string, string][] = [
    ['between two pieces', `SELECT${long}1`, 'SELECT 1'],
    [
      'after a line comment',
      `SELECT 1 -- one${long}\n, 2`,
      'SELECT 1 -- one\n, 2',
    ],
  ];
  for (const [name, typed, expected] of slow)
    it(`is quick on a long run of spaces ${name}`, () => {
      const started = performance.now();
      const out = pg(typed);
      const took = performance.now() - started;
      expect(out).toBe(expected);
      expect(took).toBeLessThan(2000);
    });

  it('is quick on a string of many lines', () => {
    // It took 5 seconds or more when each line read all the lines before it.
    const string = `'${'some words here\n'.repeat(30_000)}'`;
    const started = performance.now();
    const out = pg(`SELECT ${string}`);
    const took = performance.now() - started;
    expect(out === `SELECT\n  ${string}`).toBe(true);
    expect(took).toBeLessThan(2000);
  });

  it('keeps the whitespace at the start and the end as typed', () => {
    const gap = ' \t\r\n\f\v ';
    expect(reshape(`${gap}SELECT  1${gap}`, 'SELECT 1', 'postgres')).toBe(
      `${gap}SELECT 1${gap}`,
    );
    // A no-break space is part of a name, not whitespace.
    expect(reshape('SELECT  1\u00a0 \t', 'SELECT 1\u00a0', 'postgres')).toBe(
      'SELECT 1\u00a0 \t',
    );
    // Only whitespace: once, not twice.
    expect(reshape(gap, '', 'postgres')).toBe(gap);
    expect(reshape('', '', 'postgres')).toBe('');
  });

  // Random SQL-looking text with random whitespace: whatever Format gives
  // back keeps every piece, and formatting it again changes nothing.
  it('keeps the invariant on random SQL, and a second Format is a no-op', () => {
    const TOKENS = [
      'select',
      'from',
      'where',
      'and',
      'or',
      'not',
      'in',
      'as',
      'case',
      'when',
      'then',
      'else',
      'end',
      'join',
      'on',
      'group',
      'by',
      'order',
      'limit',
      'count',
      'max',
      'a',
      'b',
      'T1',
      'x_1',
      '1',
      '2.5',
      '1e-5',
      '0x1F',
      '(',
      ')',
      ',',
      ';',
      '.',
      '*',
      '+',
      '-',
      '/',
      '%',
      '=',
      '<',
      '>',
      '!',
      '!=',
      '<=',
      '>=',
      '<>',
      '<=>',
      '||',
      '&&',
      '::',
      ':=',
      '@x',
      '@@v',
      '?',
      '$1',
      "'a  b'",
      "'it''s'",
      "E'a\\'b'",
      "N'x'",
      "U&'x'",
      '"Q  n"',
      '`b  q`',
      '-- c',
      '/* x  y */',
      '/* a\n  b */',
      '# h',
      '$$ d  $$',
      '$t$ e $t$',
      '\\',
      '{',
      '}',
      '[',
      ']',
      '~',
      '^',
      '&',
      '|',
      '#',
    ];
    const GAPS = ['', '', ' ', '  ', '\n', '\n  ', '\t', ' \n '];
    let seed = 20261207;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    let formatted = 0,
      refused = 0;
    for (let round = 0; round < 3000; round++) {
      const engine: Engine = 'postgres';
      let sql = '';
      for (let k = 0, n = 2 + random(25); k < n; k++)
        sql +=
          TOKENS[random(TOKENS.length)] + (GAPS[random(GAPS.length)] ?? '');
      let out: string;
      try {
        out = formatSql(sql, engine);
      } catch {
        refused++;
        continue;
      }
      formatted++;
      expect(pieces(out), `${engine}: ${JSON.stringify(sql)}`).toEqual(
        pieces(sql),
      );
      expect(onlyLayoutChanged(sql, out, engine), JSON.stringify(sql)).toBe(
        true,
      );
      expect(formatSql(out, engine), JSON.stringify(sql)).toBe(out);
    }
    // Most soup is refused by the formatter itself (it cannot parse it);
    // enough of it is formatted for the test to mean something.
    expect(formatted).toBeGreaterThan(600);
    expect(formatted + refused).toBe(3000);
  });
  it('keeps the invariant on random statements, and refuses few of them', () => {
    const OPERANDS = [
      'a',
      'b.c',
      'T1',
      '1',
      '-1',
      '2.5',
      '1e-5',
      "'a  b'",
      "N'x'",
      '"Q n"',
      'count(*)',
      'count (a)',
      'max(a)',
      'now()',
      '@x',
      '?',
      'null',
    ];
    const OPERATORS = [
      '=',
      '!=',
      '<>',
      '<',
      '>=',
      '+',
      '-',
      '*',
      '/',
      '!!',
      '=-',
      'and',
      'or',
      '||',
    ];
    const GAPS = ['', ' ', '  ', '\n', '\n    '];
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const pick = <T>(list: T[]) => list[random(list.length)] as T;
    const gap = () => pick(GAPS);
    const space = () => pick(GAPS.slice(2)) || ' ';
    const expression = () => {
      let out = pick(OPERANDS);
      for (let k = random(4); k > 0; k--) {
        const operator = pick(OPERATORS);
        const word = /^[a-z]/.test(operator);
        out +=
          (word ? space() : gap()) +
          operator +
          (word ? space() : gap()) +
          pick(OPERANDS);
      }
      return out;
    };
    let refused = 0;
    for (let round = 0; round < 2000; round++) {
      const engine: Engine = 'postgres';
      const columns = Array.from({ length: 1 + random(6) }, expression);
      let sql = `select${space()}${columns.join(`,${gap()}`)}${space()}from${space()}t${random(9)}`;
      if (random(2)) sql += `${space()}where${space()}${expression()}`;
      if (random(2)) sql += `${space()}order${space()}by${space()}1`;
      if (random(3) === 0) sql += `${space()}-- note${random(2) ? '\n' : ''}`;
      let out: string;
      try {
        out = formatSql(sql, engine);
      } catch {
        refused++;
        continue;
      }
      expect(pieces(out), `${engine}: ${JSON.stringify(sql)}`).toEqual(
        pieces(sql),
      );
      expect(onlyLayoutChanged(sql, out, engine), JSON.stringify(sql)).toBe(
        true,
      );
      expect(formatSql(out, engine), JSON.stringify(sql)).toBe(out);
    }
    expect(refused).toBeLessThan(100);
  });
});
