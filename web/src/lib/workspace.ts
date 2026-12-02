import type { Engine, SchemaTree } from '../api/types';
/** A case-insensitive glob where `*` matches any run of characters. */
function glob(pattern: string, value: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(value.toLowerCase());
}
/**
 * Whether a blocked-table pattern (`table`, `schema.table`, `schema.*`,
 * `*.table`) covers `schema.table`, as the gateway's guard decides it. The
 * catalog part of a three-part pattern is ignored.
 */
export function tableBlocked(
  pattern: string,
  schema: string,
  table: string,
): boolean {
  const parts = pattern.split('.');
  const tablePattern = parts.pop() ?? '';
  const schemaPattern = parts.pop();
  return (
    glob(tablePattern, table) &&
    (schemaPattern === undefined || glob(schemaPattern, schema))
  );
}
/**
 * Always quotes, so a name can never be read as a keyword: reserved words
 * differ by dialect and grow with each server release (MySQL 8.0 reserved
 * `rank` and `groups`), and a list kept here would drift. Quoting also keeps
 * the case the schema reported.
 */
export function quoteName(name: string, engine: Engine): string {
  return engine === 'mysql'
    ? `\`${name.replaceAll('`', '``')}\``
    : `"${name.replaceAll('"', '""')}"`;
}
type Table = SchemaTree['schemas'][number]['tables'][number];
/**
 * Why a new tab has no starter query: the schema has no table with columns,
 * or the policy blocks every one of them.
 */
export type NoStarter = 'none' | 'blocked';
/**
 * The query a new tab starts with: the first few columns of a table the
 * policy does not block, limited to ten rows. A table in `defaultSchema`
 * (`public`, or the MySQL database) comes first, then base tables before
 * views; otherwise the server's order is kept. Empty when the schema has no
 * such table (or is not loaded), so the editor never starts with a query on a
 * table that may not exist; `missing` says why.
 */
export function starterQuery(
  schema: SchemaTree | undefined,
  blocked: string[],
  engine: Engine,
  defaultSchema?: string,
): { sql: string; missing?: NoStarter } {
  const candidates: { schema: string; table: Table; rank: number }[] = [];
  let readable = false;
  for (const namespace of schema?.schemas ?? [])
    for (const table of namespace.tables) {
      if (!table.columns.length) continue;
      readable = true;
      if (blocked.some((p) => tableBlocked(p, namespace.name, table.name)))
        continue;
      const rank =
        (namespace.name === defaultSchema ? 0 : 2) +
        (table.kind === 'table' ? 0 : 1);
      candidates.push({ schema: namespace.name, table, rank });
    }
  // A stable sort keeps the server's order within a rank.
  const best = candidates.sort((a, b) => a.rank - b.rank)[0];
  if (!best) return { sql: '', missing: readable ? 'blocked' : 'none' };
  const columns = best.table.columns
    .slice(0, 4)
    .map((column) => quoteName(column.name, engine))
    .join(', ');
  const name = `${quoteName(best.schema, engine)}.${quoteName(best.table.name, engine)}`;
  return { sql: `SELECT ${columns}\nFROM ${name}\nLIMIT 10;` };
}
export type QueryTab = {
  id: string;
  name: string;
  sql: string;
  savedSql: string;
  /**
   * Made by the console while the starter query was not known, and the
   * person has neither focused nor changed it since: only such a tab is
   * filled with the starter when it arrives.
   */
  awaitingStarter?: boolean;
};
/** Accepts the existing draft format and rejects malformed browser storage. */
export function loadDrafts(text: string | null): QueryTab[] {
  try {
    const stored: unknown = JSON.parse(text ?? 'null');
    if (!Array.isArray(stored)) return [];
    return stored
      .filter(
        (tab): tab is QueryTab =>
          !!tab &&
          typeof tab === 'object' &&
          typeof tab.id === 'string' &&
          typeof tab.sql === 'string' &&
          typeof tab.name === 'string',
      )
      .map(({ awaitingStarter, ...tab }) => ({
        ...tab,
        savedSql: typeof tab.savedSql === 'string' ? tab.savedSql : tab.sql,
        // Only a tab that is still empty can still be waiting; a draft from
        // before the flag existed was emptied by the person, so it is not.
        ...(awaitingStarter === true && !tab.sql
          ? { awaitingStarter: true }
          : {}),
      }));
  } catch {
    return [];
  }
}
export function moveTab(
  tabs: QueryTab[],
  from: number,
  to: number,
): QueryTab[] {
  if (from < 0 || to < 0 || from >= tabs.length || to >= tabs.length)
    return tabs;
  const result = [...tabs],
    tab = result.splice(from, 1)[0];
  if (tab) result.splice(to, 0, tab);
  return result;
}
export function closeTab(tabs: QueryTab[], index: number, active: string) {
  const remaining = tabs.filter((_, i) => i !== index);
  return {
    tabs: remaining,
    active: remaining.some((tab) => tab.id === active)
      ? active
      : (remaining[Math.max(0, index - 1)]?.id ?? ''),
  };
}
/** Policy review is completed by an actual saved policy update from the audit API. */
export function setupSteps(state: {
  clusters: number;
  policiesReviewed: number;
  users: number;
  queries: number;
}): boolean[] {
  return [
    state.clusters > 0,
    state.policiesReviewed > 0,
    state.users > 1,
    state.queries > 0,
  ];
}
/** The cluster list, filtered to `project` unless that is `all`. Links
 * build it through useClusterListPath (lib/remembered-project). */
export const clusterListPath = (project = 'all') =>
  project === 'all'
    ? '/clusters'
    : `/clusters?project_id=${encodeURIComponent(project)}`;
