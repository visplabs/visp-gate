import type { Analysis, Engine, SchemaTree, Suggestion } from '../api/types';
import { quoteName } from './workspace';

function columnsFor(table: string, schema: SchemaTree): string[] | undefined {
  const [schemaName, tableName] = table.includes('.')
    ? table.split('.', 2)
    : [undefined, table];
  const matches = schema.schemas
    .filter((s) => !schemaName || s.name.toLowerCase() === schemaName)
    .flatMap((s) => s.tables.filter((t) => t.name.toLowerCase() === tableName));
  // An unqualified name present in several schemas is ambiguous.
  return matches.length === 1 && matches[0]?.columns.length
    ? matches[0].columns.map((c) => c.name)
    : undefined;
}

/**
 * `SELECT * FROM t` with a single known table becomes an explicit column list.
 * Only the leading star is touched, so the rest of the text is kept verbatim.
 */
export function expandStar(
  sql: string,
  analysis: Analysis,
  schema: SchemaTree | undefined,
  engine: Engine,
): string | undefined {
  const [statement] = analysis.statements;
  if (!schema || analysis.statements.length !== 1 || !statement) return;
  if (statement.kind !== 'select' || statement.tables.length !== 1) return;
  const columns = columnsFor(statement.tables[0] ?? '', schema);
  const match = /^(\s*select\s+)\*(\s+from\s)/i.exec(sql);
  if (!columns || !match) return;
  const prefix = match[1] ?? '';
  const list = columns.map((c) => quoteName(c, engine)).join(', ');
  return prefix + list + sql.slice(prefix.length + 1);
}

/** Server suggestions plus fixes only the client can build (it has the schema). */
export function withClientFixes(
  sql: string,
  analysis: Analysis | undefined,
  schema: SchemaTree | undefined,
  engine: Engine,
): Suggestion[] {
  if (!analysis || analysis.verdict === 'deny') return [];
  return (analysis.suggestions ?? []).map((suggestion) => {
    if (suggestion.code !== 'select_star' || suggestion.fix) return suggestion;
    const expanded = expandStar(sql, analysis, schema, engine);
    return expanded
      ? {
          ...suggestion,
          fix: { label: 'List columns', sql: expanded, action: 'replace' },
        }
      : suggestion;
  });
}
