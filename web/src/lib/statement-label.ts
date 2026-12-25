/** Comments, blank lines and spaces before a statement's SQL. */
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/;

/**
 * The results' label for `statement`: its first line of SQL, past any
 * comments above it, with " …" when more lines follow. A statement that is
 * only comments shows its first line.
 */
export function statementLabel(statement: string): string {
  const whole = statement.trim();
  const sql = whole.replace(LEADING_COMMENTS, '');
  const lines = (sql || whole).split('\n');
  return `${(lines[0] ?? '').trimEnd()}${lines.length > 1 ? ' …' : ''}`;
}
