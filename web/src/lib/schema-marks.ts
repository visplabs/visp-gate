// What the policy does to the schema's columns and tables, as the gateway
// decides it, and the tables a statement names that the schema as loaded
// does not have.
import type { Analysis, Engine, SchemaTree } from '../api/types';
import { tableBlocked } from './workspace';

/** A case-insensitive glob where `*` is any run of characters and `?` one
 * character, as the gateway's masking matches a column name
 * (crates/vda-core/src/masking.rs). */
function columnGlob(pattern: string, value: string): boolean {
  const source = pattern
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^${source}$`, 's').test(value.toLowerCase());
}

/** Whether a masked-column pattern list covers `column` of `schema.table`:
 * an unqualified pattern (`email`, `*password*`) masks the column in every
 * table; a qualified one (`users.ssn`, `public.users.ssn`) only in the
 * tables its table part names. */
export function columnMasked(
  patterns: readonly string[],
  schema: string,
  table: string,
  column: string,
): boolean {
  return patterns.some((pattern) => {
    const dot = pattern.lastIndexOf('.');
    if (dot < 0) return columnGlob(pattern, column);
    return (
      columnGlob(pattern.slice(dot + 1), column) &&
      tableBlocked(pattern.slice(0, dot), schema, table)
    );
  });
}

/** Whether a blocked-table pattern list covers `schema.table`. */
export const tableBlockedBy = (
  patterns: readonly string[],
  schema: string,
  table: string,
) => patterns.some((pattern) => tableBlocked(pattern, schema, table));

/** The schema read stops at this many tables (crates/vda-connectors
 * schema.rs): at the limit, a missing table may only be cut off. */
const SCHEMA_LIMIT = 5000;
/** Kinds whose tables must already exist. A script that creates, drops or
 * renames tables is not checked at all: a later statement may use them. */
const CHECKED = new Set([
  'select',
  'explain',
  'insert',
  'update',
  'delete',
  'merge',
]);

/**
 * The tables `analysis` names (as the gateway lists them: lower case,
 * `schema.table` when qualified, without CTE names and table functions)
 * that the schema as loaded does not have. Says nothing when it cannot
 * know: no schema, a schema cut at the server's limit, a schema it did not
 * load (another database, a system schema, one without tables), a system
 * catalog, or a script that changes the schema.
 */
export function unknownTables(
  analysis: Analysis | undefined,
  schema: SchemaTree | undefined,
  engine: Engine,
): string[] {
  if (!analysis || !schema) return [];
  const count = schema.schemas.reduce((n, s) => n + s.tables.length, 0);
  if (count >= SCHEMA_LIMIT) return [];
  if (analysis.statements.some((s) => !CHECKED.has(s.kind))) return [];
  const loaded = new Map<string, Set<string>>();
  for (const namespace of schema.schemas)
    loaded.set(
      namespace.name.toLowerCase(),
      new Set(namespace.tables.map((t) => t.name.toLowerCase())),
    );
  const anywhere = (name: string) =>
    [...loaded.values()].some((tables) => tables.has(name));
  const missing: string[] = [];
  for (const statement of analysis.statements)
    for (const raw of statement.tables ?? []) {
      const name = raw.toLowerCase();
      const dot = name.lastIndexOf('.');
      const known =
        dot < 0
          ? anywhere(name) ||
            // PostgreSQL finds its catalogs without a schema name; MySQL's
            // DUAL is no table.
            (engine === 'postgres' ? name.startsWith('pg_') : name === 'dual')
          : !loaded.has(name.slice(0, dot)) ||
            !!loaded.get(name.slice(0, dot))?.has(name.slice(dot + 1));
      if (!known && !missing.includes(name)) missing.push(name);
    }
  return missing;
}
