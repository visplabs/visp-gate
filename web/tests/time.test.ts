// E14 E21: one time policy. Every date and time the console shows comes
// from lib/time, in English, in the browser's zone (or UTC when chosen).
import { describe, expect, it } from 'vitest';
import * as time from '../src/lib/time';

const {
  dayKey,
  dayLabel,
  datePreset,
  expiryLabel,
  formatClock,
  formatExact,
  formatTime,
  instant,
  relativeTime,
  timeValue,
} = time;

const COLOMBO = 'Asia/Colombo',
  NEW_YORK = 'America/New_York',
  UTC = 'UTC';

describe('E14: absolute times, one format in every zone', () => {
  // 21:38:15 UTC on 5 December 2026 is 03:08 on the 6th in Colombo.
  const at = '2026-12-05T21:38:15Z',
    now = Date.parse('2026-12-06T00:00:00Z');
  it('reads the same in each zone, named', () => {
    expect(formatTime(at, { zone: COLOMBO, now })).toBe(
      'Dec 6, 03:08 GMT+5:30',
    );
    expect(formatTime(at, { zone: NEW_YORK, now })).toBe('Dec 5, 16:38 EST');
    expect(formatTime(at, { zone: UTC, now })).toBe('Dec 5, 21:38 UTC');
  });
  it('says the year when it is not this year, or when asked always', () => {
    expect(formatTime('2025-12-05T21:38:15Z', { zone: UTC, now })).toBe(
      'Dec 5, 2025, 21:38 UTC',
    );
    expect(formatTime(at, { zone: UTC, now, year: 'always' })).toBe(
      'Dec 5, 2026, 21:38 UTC',
    );
    // "This year" is the year where the person is: on 1 January in
    // Colombo, 31 December UTC is last year.
    const newYear = Date.parse('2026-12-31T20:00:00Z');
    expect(
      formatTime('2026-12-31T10:00:00Z', { zone: COLOMBO, now: newYear }),
    ).toBe('Dec 31, 2026, 15:30 GMT+5:30');
    expect(
      formatTime('2026-12-31T10:00:00Z', { zone: UTC, now: newYear }),
    ).toBe('Dec 31, 10:00 UTC');
  });
  it('tells two values a year apart from each other', () => {
    expect(formatTime('2025-12-02T10:00:00Z', { zone: UTC, now })).not.toBe(
      formatTime('2026-12-02T10:00:00Z', { zone: UTC, now }),
    );
  });
  it('the exact time has the year and the seconds', () => {
    expect(formatExact(at, { zone: COLOMBO })).toBe(
      'Dec 6, 2026, 03:08:15 GMT+5:30',
    );
    expect(formatExact(at, { zone: UTC })).toBe('Dec 5, 2026, 21:38:15 UTC');
  });
  it('a time of day is 24-hour, midnight is 00', () => {
    expect(formatClock('2026-12-05T18:30:05Z', { zone: COLOMBO })).toBe(
      '00:00:05',
    );
    expect(formatClock(at, { zone: NEW_YORK })).toBe('16:38:15');
  });
  it('New York across the change to summer time', () => {
    // Clocks went from 02:00 EST to 03:00 EDT on 8 March 2026 (07:00 UTC).
    const march = Date.parse('2026-03-09T12:00:00Z');
    expect(
      formatTime('2026-03-08T06:59:00Z', { zone: NEW_YORK, now: march }),
    ).toBe('Mar 8, 01:59 EST');
    expect(
      formatTime('2026-03-08T07:00:00Z', { zone: NEW_YORK, now: march }),
    ).toBe('Mar 8, 03:00 EDT');
    // 04:59 UTC on the 8th is still the 7th in New York.
    expect(dayKey('2026-03-08T04:59:00Z', NEW_YORK)).toBe('2026-03-07');
    expect(dayKey('2026-03-08T05:00:00Z', NEW_YORK)).toBe('2026-03-08');
    // The 8th has 23 hours there; its last minute is still the 8th.
    expect(dayKey('2026-03-09T03:59:00Z', NEW_YORK)).toBe('2026-03-08');
    expect(dayLabel('2026-03-08T05:00:00Z', march, NEW_YORK)).toBe('Yesterday');
    expect(datePreset(2, march, NEW_YORK)).toEqual({
      from: '2026-03-08',
      to: '2026-03-09',
    });
  });
});

describe('E21: relative times', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const ahead = (ms: number) => new Date(now + ms).toISOString();
  const MIN = 60_000,
    HOUR = 60 * MIN,
    DAY = 24 * HOUR;
  it('the past, in units that read naturally', () => {
    expect(relativeTime(ago(20_000), now)).toBe('Just now');
    expect(relativeTime(ago(MIN), now)).toBe('1 min ago');
    expect(relativeTime(ago(59 * MIN), now)).toBe('59 min ago');
    expect(relativeTime(ago(HOUR), now)).toBe('1 hr ago');
    expect(relativeTime(ago(23 * HOUR), now)).toBe('23 hr ago');
    expect(relativeTime(ago(DAY), now)).toBe('1 day ago');
    expect(relativeTime(ago(30 * DAY), now)).toBe('30 days ago');
  });
  it('longer ago, the date', () => {
    expect(relativeTime(ago(31 * DAY), now, { zone: UTC })).toBe('Nov 4');
    expect(relativeTime('2025-06-01T10:00:00Z', now, { zone: UTC })).toBe(
      'Jun 1, 2025',
    );
  });
  it('the future never reads "Just now"', () => {
    // Seconds ahead is the gateway's clock running ahead of the browser's.
    expect(relativeTime(ahead(5_000), now)).toBe('Just now');
    expect(relativeTime(ahead(90_000), now)).toBe('In 2 min');
    expect(relativeTime(ahead(2 * HOUR), now)).toBe('In 2 hr');
    expect(relativeTime(ahead(2 * HOUR + 5 * MIN), now)).toBe('In 2 hr 5 min');
    expect(relativeTime(ahead(3 * DAY), now)).toBe('In 3 days');
    expect(relativeTime(ahead(90 * DAY), now, { zone: UTC })).toBe(
      'Mar 5, 2027',
    );
  });
  it('inside a sentence, lower case', () => {
    expect(relativeTime(ago(20_000), now, { sentence: true })).toBe('just now');
    expect(relativeTime(ahead(2 * HOUR), now, { sentence: true })).toBe(
      'in 2 hr',
    );
    expect(relativeTime(ago(5 * MIN), now, { sentence: true })).toBe(
      '5 min ago',
    );
    // A date keeps its capital.
    expect(
      relativeTime('2025-06-01T10:00:00Z', now, { sentence: true, zone: UTC }),
    ).toBe('Jun 1, 2025');
  });
  it('an expiry counts down in the same units', () => {
    expect(expiryLabel(ahead(30 * DAY), now)).toBe('Expires in 30 days');
    expect(expiryLabel(ahead(DAY), now)).toBe('Expires in 1 day');
    expect(expiryLabel(ahead(HOUR + 15 * MIN), now)).toBe(
      'Expires in 1 hr 15 min',
    );
    expect(expiryLabel(ahead(2 * HOUR), now)).toBe('Expires in 2 hr');
    expect(expiryLabel(ahead(30_000), now)).toBe('Expires in 1 min');
    expect(expiryLabel(ago(MIN), now)).toBe('Expired');
    expect(expiryLabel(ahead(400 * DAY), now)).toMatch(
      /^Expires Jan \d+, 2028$/,
    );
  });
});

describe('E21: a time left', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const ahead = (ms: number) => new Date(now + ms).toISOString();
  const HOUR = 3_600_000,
    DAY = 24 * HOUR;
  it('reads as an expiry does, in the same units', () => {
    const { timeLeft } = time as Record<string, unknown> as {
      timeLeft: (value: string, now: number, days?: number) => string | null;
    };
    for (const ms of [36 * HOUR, 20 * HOUR, 7 * DAY, 90_000, 30_000])
      expect(`Expires in ${timeLeft(ahead(ms), now)}`).toBe(
        expiryLabel(ahead(ms), now),
      );
    expect(timeLeft(ahead(36 * HOUR), now)).toBe('1 day');
    expect(timeLeft(ahead(20 * HOUR), now)).toBe('20 hr');
    // Within a number of days, or nothing.
    expect(timeLeft(ahead(7 * DAY), now, 7)).toBe('7 days');
    expect(timeLeft(ahead(7 * DAY + 60_000), now, 7)).toBeNull();
    expect(timeLeft(ahead(0), now)).toBeNull();
    expect(timeLeft(ahead(-HOUR), now)).toBeNull();
    expect(timeLeft('not a time', now)).toBeNull();
  });
  it('the Agents list takes its countdown from here', async () => {
    const facts: Record<string, unknown> =
      await import('../src/features/agents/facts');
    const token = (hours: number) => ({
      id: String(hours),
      hint: 'abcd',
      created_at: ahead(-DAY),
      expires_at: ahead(hours * HOUR),
      revoked_at: null,
      last_used_at: null,
    });
    const tokens = (
      facts.activeTokens as (
        agent: { tokens: ReturnType<typeof token>[] },
        now: number,
      ) => Record<string, unknown>
    )({ tokens: [token(200), token(36), token(-2)] }, now);
    // The moment the first live token ends, not a count of days.
    expect(tokens).toEqual({ count: 2, endsAt: ahead(36 * HOUR) });
  });
});

describe('E21: day headings', () => {
  it('Today, Yesterday, then the date with its year when not this year', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    expect(dayLabel('2026-12-05T01:00:00Z', now, UTC)).toBe('Today');
    expect(dayLabel('2026-12-04T23:00:00Z', now, UTC)).toBe('Yesterday');
    expect(dayLabel('2026-12-01T23:00:00Z', now, UTC)).toBe('Dec 1');
    expect(dayLabel('2025-12-01T23:00:00Z', now, UTC)).toBe('Dec 1, 2025');
  });
  it('follow the clock: after midnight, today is yesterday', () => {
    const row = '2026-12-05T18:00:00Z'; // 23:30 in Colombo
    expect(dayLabel(row, Date.parse('2026-12-05T18:29:00Z'), COLOMBO)).toBe(
      'Today',
    );
    expect(dayLabel(row, Date.parse('2026-12-05T18:31:00Z'), COLOMBO)).toBe(
      'Yesterday',
    );
  });
});

describe('E21: invalid, missing and zero timestamps', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const bad = ['not a time', '2026-13-45T99:00:00Z', '1', 'Invalid Date'];
  const zero = ['1970-01-01T00:00:00Z', '0001-01-01T00:00:00Z'];
  it('are not instants', () => {
    for (const value of [...bad, ...zero, '', null, undefined])
      expect(instant(value)).toBeNull();
    expect(instant('2026-12-05T12:00:00Z')).toBe(now);
  });
  it('read "Unknown", or what the field says when there is none', () => {
    for (const value of [...bad, ...zero]) {
      expect(formatTime(value)).toBe('Unknown');
      expect(formatExact(value)).toBe('Unknown');
      expect(formatClock(value)).toBe('Unknown');
      expect(relativeTime(value, now)).toBe('Unknown');
      expect(relativeTime(value, now)).not.toMatch(/days ago/);
      expect(expiryLabel(value, now)).toBe('Expiry unknown');
      expect(dayKey(value)).toBeNull();
      expect(dayLabel(value, now)).toBe('Unknown date');
    }
    expect(formatTime(null)).toBe('Unknown');
    expect(formatTime(null, { missing: 'Never' })).toBe('Never');
    expect(formatTime('', { missing: 'Never' })).toBe('Never');
    expect(relativeTime(null, now, { missing: 'Never' })).toBe('Never');
    expect(relativeTime(null, now, { missing: 'Never', sentence: true })).toBe(
      'never',
    );
  });
  it('a database value that is not a real time is shown as sent', () => {
    expect(timeValue('2026-02-30T10:00:00Z')).toBeNull();
    expect(timeValue('not a time')).toBeNull();
  });
});

describe('E14: one module formats every time', () => {
  it('the older helpers are gone', async () => {
    const utils: Record<string, unknown> = await import('../src/lib/utils');
    expect(utils.formatTime).toBeUndefined();
    expect(utils.formatClock).toBeUndefined();
    const diff: Record<string, unknown> = await import('../src/lib/sql-diff');
    expect(diff.expiryLabel).toBeUndefined();
  });
});
