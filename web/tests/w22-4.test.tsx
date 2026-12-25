// W22.4: shell, palette, focus and shared UI, with the W23 time items.
// Each test fails on the code before its fix.
import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import * as Tooltip from '@radix-ui/react-tooltip';
import { createMockTransport } from '../src/api/mock';
import type { User } from '../src/api/types';
import { dayLabel, noonOf, relativeTime, zoneDates } from '../src/lib/time';
import { endedAt } from '../src/lib/approval-presentation';
import { activeTokens, tokenState } from '../src/features/agents/facts';
import { ClockTime } from '../src/components/ui/time';
import { holdConsolePage, rememberConsolePage } from '../src/lib/page-title';

const NOW = Date.parse('2026-12-05T12:00:00Z');

describe('W22.4 times ahead and around a clock change', () => {
  it('a time 61 s ahead reads "In 1 min", as one 61 s ago reads "1 min ago"', () => {
    expect(relativeTime(NOW + 61_000, NOW)).toBe('In 1 min');
    expect(relativeTime(NOW + 119_000, NOW)).toBe('In 1 min');
    expect(relativeTime(NOW - 61_000, NOW)).toBe('1 min ago');
  });
  it('the zone of a date filter is named as rows name it, on the filter’s day', () => {
    const zone = 'America/New_York';
    expect(zoneDates(zone, Date.parse('2026-07-15T16:00:00Z'))).toBe(
      'Dates in your time zone (EDT)',
    );
    expect(zoneDates(zone, Date.parse('2026-01-15T17:00:00Z'))).toBe(
      'Dates in your time zone (EST)',
    );
    expect(zoneDates('UTC')).toBe('UTC dates');
  });
  it('noonOf is noon of the day here, or now without a day', () => {
    expect(new Date(noonOf('2026-07-15')).getHours()).toBe(12);
    expect(Math.abs(noonOf(undefined) - Date.now())).toBeLessThan(1000);
    expect(Math.abs(noonOf('not a day') - Date.now())).toBeLessThan(1000);
  });
  it('autumn clock change: the 25-hour day is still one day', () => {
    const zone = 'America/New_York';
    // 2026-11-01 has 25 hours there: 01:00-02:00 happens twice.
    const now = Date.parse('2026-11-02T08:30:00Z'); // 03:30 EST, Nov 2
    expect(dayLabel('2026-11-01T04:30:00Z', now, zone)).toBe('Yesterday'); // 00:30 EDT
    expect(dayLabel('2026-11-01T05:30:00Z', now, zone)).toBe('Yesterday'); // 01:30 EDT
    expect(dayLabel('2026-11-01T06:30:00Z', now, zone)).toBe('Yesterday'); // 01:30 EST
    expect(dayLabel('2026-11-02T04:59:00Z', now, zone)).toBe('Yesterday'); // 23:59 EST
    expect(dayLabel('2026-11-02T05:00:00Z', now, zone)).toBe('Today');
    expect(dayLabel('2026-10-31T03:59:00Z', now, zone)).toBe('Oct 30');
  });
});

describe('W22.4 inconsistent data says nothing false', () => {
  const approval = {
    status: 'executed' as const,
    executed_at: '2099-01-01T00:00:00Z',
    reviewed_at: null,
    expires_at: '2026-12-06T00:00:00Z',
  };
  it('an end in the future, or not a time, is not said', () => {
    expect(endedAt(approval, NOW)).toBeNull();
    expect(endedAt({ ...approval, executed_at: 'soon' }, NOW)).toBeNull();
    expect(
      endedAt(
        { ...approval, status: 'expired', expires_at: '2026-12-05T12:02:00Z' },
        NOW,
      ),
    ).toBeNull();
    // Within a minute of the clock is now.
    expect(
      endedAt({ ...approval, executed_at: '2026-12-05T12:00:30Z' }, NOW),
    ).toEqual({ label: 'Ran', at: '2026-12-05T12:00:30Z' });
  });
  it('a token whose expiry is not a time has not expired, and hides no countdown', () => {
    expect(tokenState({ revoked_at: null, expires_at: 'never' }, NOW)).toBe(
      'Active',
    );
    const tokens = [
      { revoked_at: null, expires_at: 'never' },
      { revoked_at: null, expires_at: '2026-12-09T00:00:00Z' },
    ];
    expect(
      activeTokens({ tokens } as Parameters<typeof activeTokens>[0], NOW),
    ).toEqual({ count: 2, endsAt: '2026-12-09T00:00:00Z' });
  });
});

describe('W22.4 a clock time is reached like a relative time', () => {
  it('ClockTime can take the focus, and its detail is in its words', () => {
    const html = renderToStaticMarkup(
      <Tooltip.Provider>
        <ClockTime value="2026-12-05T09:08:00Z" />
      </Tooltip.Provider>,
    );
    expect(html).toMatch(/<time[^>]*tabindex="0"/);
    expect(html).toContain('moment-detail');
  });
});

describe('W22.4 the last page is not rewritten while the session has expired', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  afterEach(() => holdConsolePage(false));
  it('Back or Forward under the dialog does not move it; signing out clears it', () => {
    Object.assign(globalThis, { sessionStorage: storage });
    rememberConsolePage('/history');
    holdConsolePage(true);
    rememberConsolePage('/users');
    expect(store.get('vda.lastPage')).toBe('/history');
    rememberConsolePage(null);
    expect(store.has('vda.lastPage')).toBe(false);
  });
});

describe('W22.4 the demo server compares emails as the server does', () => {
  it('signs in with spaces and capitals, and stores a new email in lower case', async () => {
    const api = createMockTransport({ delay: 0 });
    const { user } = await api<{ user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: '  Admin@VISP.dev ',
        password: 'demo-password',
      }),
    });
    expect(user.email).toBe('admin@visp.dev');
    const made = await api<User>('/users', {
      method: 'POST',
      body: JSON.stringify({
        email: ' New.Person@Visp.Dev',
        name: 'New Person',
        org_role: 'member',
        password: 'a-long-password-1',
      }),
    });
    expect(made.email).toBe('new.person@visp.dev');
  });
});
