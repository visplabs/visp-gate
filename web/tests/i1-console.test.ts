// I1 E02: a hidden database message says why, and offers the policy.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/errors';
import { queryFailure } from '../src/lib/query-failure';
import { statementLabel } from '../src/lib/statement-label';

const hidden = (details: unknown) =>
  new ApiError(
    'upstream',
    "Query failed. The database's message is hidden because it could contain values from masked columns. Errors about names and syntax are shown, so this one is most likely about values.",
    502,
    details,
  );

describe('I1 E02 a hidden database message', () => {
  it('says it was hidden because it could contain masked values', () => {
    const failure = queryFailure(hidden({ reason: 'hidden' }));
    expect(failure.hint).toContain(
      'The database’s message was hidden to protect masked values: it could contain values from masked columns.',
    );
    expect(failure.detail).toBeNull();
  });
  it('offers the policy after the edit', () => {
    expect(queryFailure(hidden({ reason: 'hidden' })).actions).toEqual([
      'edit',
      'policy',
    ]);
  });
  it('names no rule or table: the answer does not carry one', () => {
    const failure = queryFailure(
      hidden({ reason: 'hidden', rule: 'users.ssn', table: 'users' }),
    );
    expect(`${failure.title} ${failure.hint}`).not.toMatch(/users|ssn/);
  });
  it('other failures do not offer the policy', () => {
    expect(
      queryFailure(
        new ApiError('upstream', 'syntax error', 502, { reason: 'database' }),
      ).actions,
    ).not.toContain('policy');
  });
});

// I1 E22: the results' label is the statement's first line of SQL, not a
// comment above it.
describe('I1 E22 the results label', () => {
  it('is the first line, with … when more follows', () => {
    expect(statementLabel('SELECT 1')).toBe('SELECT 1');
    expect(statementLabel('  SELECT id\nFROM users\n')).toBe('SELECT id …');
  });
  it('skips the comments before the SQL', () => {
    expect(statementLabel('-- monthly report\nSELECT id\nFROM t')).toBe(
      'SELECT id …',
    );
    expect(statementLabel('/* why\n   this */\n\nSELECT 1')).toBe('SELECT 1');
    expect(statementLabel('# mysql note\nSELECT 1')).toBe('SELECT 1');
    expect(statementLabel('/* a */ SELECT 1 -- b')).toBe('SELECT 1 -- b');
  });
  it('a statement that is only a comment shows that comment', () => {
    expect(statementLabel('-- nothing yet')).toBe('-- nothing yet');
  });
});
