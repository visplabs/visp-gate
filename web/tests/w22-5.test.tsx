// W22.5: the W22.1 review's leftovers. Each test fails on the code before
// its fix.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/errors';
import type { HistoryEntry } from '../src/api/types';
import { historyState, triedOnly } from '../src/lib/history';
import { queryFailure } from '../src/lib/query-failure';
import { message } from '../src/lib/utils';

const write = (verdict: HistoryEntry['verdict']) =>
  ({ kind: 'approved_write', status: 'blocked', verdict }) as const;

describe('W22.5 an approved write the gateway refused to run', () => {
  it('reads "Not run" only when the lowered row limit stopped it', () => {
    expect(historyState(write('requires_approval'))).toEqual({
      kind: 'not_run',
      words: 'Not run',
    });
  });
  it('reads Blocked when the policy now denies it, or the cost limit stops it', () => {
    expect(historyState(write('deny'))).toEqual({
      kind: 'verdict',
      verdict: 'blocked',
      detail: null,
    });
  });
  it('was tried, not run, either way', () => {
    expect(triedOnly(write('deny'))).toBe(true);
    expect(triedOnly(write('requires_approval'))).toBe(true);
    expect(triedOnly({ kind: 'approved_write', status: 'ok' })).toBe(false);
  });
});

const upstream = (message: string, reason?: string) =>
  new ApiError('upstream', message, 502, reason ? { reason } : null);
const STORED_LOGIN =
  'an administrator of this cluster must check its stored login';

describe('W22.5 a refused login is told by its phrases, not a word', () => {
  for (const message of [
    'password authentication failed for user "vda"',
    "Access denied for user 'vda'@'10.0.0.4' (using password: YES)",
    'role "vda" is not permitted to log in',
    'no pg_hba.conf entry for host "10.0.0.4", user "vda", database "shop"',
  ])
    it(`points at the stored login: ${message}`, () => {
      expect(queryFailure(upstream(message, 'unavailable')).hint).toContain(
        STORED_LOGIN,
      );
    });
  it('does not read a table name as a login', () => {
    expect(
      queryFailure(
        upstream('database "login_events" does not exist', 'unavailable'),
      ).hint,
    ).not.toContain(STORED_LOGIN);
  });
});

describe('W22.5 an unknown reason with no message', () => {
  it('does not point at a message above', () => {
    const failure = queryFailure(upstream('', 'brand_new_reason'));
    expect(failure.hint).not.toContain('above');
    expect(failure.hint).toContain('no message');
    // With a message, it does.
    expect(queryFailure(upstream('x', 'brand_new_reason')).hint).toContain(
      'Its message is above.',
    );
  });
});

describe('W22.5 the server’s words about waiting', () => {
  const busy = (text: string) => message(new ApiError('busy', text, 503));
  it('adds no full stop after a colon or an ellipsis', () => {
    expect(busy('Limit reached:')).toBe(
      'Limit reached: Wait a moment before trying again.',
    );
    expect(busy('Try again in a moment…')).toBe('Try again in a moment…');
    expect(busy('Please wait...')).toBe('Please wait...');
  });
  it('takes "wait" as a word, not inside "awaiting" or "waiters"', () => {
    expect(busy('Too many waiters')).toBe(
      'Too many waiters. Wait a moment before trying again.',
    );
    expect(busy('Queue is awaiting a slot')).toBe(
      'Queue is awaiting a slot. Wait a moment before trying again.',
    );
    expect(busy('Please wait')).toBe('Please wait.');
  });
});
