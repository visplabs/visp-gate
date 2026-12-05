import { describe, expect, it } from 'vitest';
import {
  environmentPolicy,
  policySummary,
  millisecondsFromSeconds,
} from '../src/lib/policy';
import { sqlParts, statementSummary } from '../src/lib/activity';
import { dayLabel, datePreset } from '../src/lib/time';

describe('policy units and environment defaults', () => {
  it('keeps subsecond limits exact and rejects unbounded values', () => {
    expect(millisecondsFromSeconds('0.125')).toBe(125);
    expect(millisecondsFromSeconds('15')).toBe(15000);
    expect(millisecondsFromSeconds('')).toBeNaN();
    expect(millisecondsFromSeconds('0')).toBeNaN();
    expect(millisecondsFromSeconds('0.0001')).toBeNaN();
    expect(millisecondsFromSeconds('Infinity')).toBeNaN();
  });
  it('matches server defaults and describes actual write restrictions', () => {
    expect(environmentPolicy('production')).toMatchObject({
      max_rows: 1000,
      statement_timeout_ms: 15000,
      allow_writes: false,
      max_cost: null,
      masked_columns: [],
    });
    expect(environmentPolicy('staging')).toMatchObject({
      max_rows: 5000,
      statement_timeout_ms: 60000,
      allow_writes: true,
    });
    expect(policySummary(environmentPolicy('production'))).toBe(
      'Reads return at most 1,000 rows. Writes are blocked. DDL is blocked.',
    );
    expect(policySummary(environmentPolicy('development'))).toContain(
      "Writes need a second person's approval.",
    );
  });
});
describe('activity presentation', () => {
  it('finds verbs and tables without treating literal or comment text as SQL', () => {
    expect(
      statementSummary(
        '-- UPDATE fake\nSELECT \'FROM fake\' FROM public.users JOIN "Order" ON true',
      ),
    ).toBe('SELECT · public.users, "Order"');
    expect(
      statementSummary("UPDATE `users` SET name = 'FROM fake' WHERE id=1"),
    ).toBe('UPDATE · `users`');
    expect(
      sqlParts("SELECT '<script>' -- comment")
        .map((part) => part.text)
        .join(''),
    ).toBe("SELECT '<script>' -- comment");
  });
  it('uses UTC calendar days consistently with loaded-record date filters', () => {
    const now = new Date('2026-10-05T00:30:00Z');
    expect(dayLabel('2026-10-05T00:05:00Z', now, 'UTC')).toBe('Today');
    expect(dayLabel('2026-10-04T23:55:00Z', now, 'UTC')).toBe('Yesterday');
    expect(datePreset(7, now, 'UTC')).toEqual({
      from: '2026-09-29',
      to: '2026-10-05',
    });
  });
  it('uses the calendar days of the zone the rows are shown in', () => {
    // 00:30 UTC on 5 October is 06:00 in Colombo; 23:55 UTC on the 4th is
    // 05:25 on the 5th there, so it is Today, not Yesterday.
    const now = new Date('2026-10-05T00:30:00Z'),
      zone = 'Asia/Colombo';
    expect(dayLabel('2026-10-04T23:55:00Z', now, zone)).toBe('Today');
    expect(dayLabel('2026-10-04T18:00:00Z', now, zone)).toBe('Yesterday');
    // Late on 5 October in Los Angeles is already the 6th in UTC.
    const evening = new Date('2026-10-06T05:00:00Z');
    expect(datePreset(1, evening, 'America/Los_Angeles')).toEqual({
      from: '2026-10-05',
      to: '2026-10-05',
    });
    expect(datePreset(1, evening, 'UTC')).toEqual({
      from: '2026-10-06',
      to: '2026-10-06',
    });
  });
});
