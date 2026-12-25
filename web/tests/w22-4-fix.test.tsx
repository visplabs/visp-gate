// W22.4 review fixes. Each test fails on the code before its fix.
import { describe, expect, it } from 'vitest';
import type { Approval, QueryResult } from '../src/api/types';
import { timelineOf } from '../src/features/approvals/decision';
import { expiryNews } from '../src/lib/approval-presentation';
import { sampleWidths } from '../src/lib/result-presentation';

const NOW = Date.parse('2026-12-06T09:00:00Z');
const request = (fields: Partial<Approval>): Approval => ({
  id: 'a1',
  cluster_id: 'c1',
  cluster_name: 'checkout-staging',
  requester: { id: 'u1', email: 'member@visp.dev', name: 'Jordan Lee' },
  sql: "UPDATE users SET name = 'x' WHERE id = 1",
  reason: 'Fix a name',
  analysis: {
    verdict: 'requires_approval',
    risk: 'high',
    statements: [],
    rewritten_sql: null,
    issues: [],
  },
  status: 'pending',
  error: null,
  error_code: null,
  sql_truncated: false,
  agent: null,
  preview: null,
  receipt: null,
  reviewer: null,
  review_note: null,
  result: null,
  created_at: '2026-12-05T10:00:00Z',
  reviewed_at: null,
  executed_at: null,
  expires_at: '2026-12-06T10:00:00Z',
  ...fields,
});
/** Each step's label and time, as the timeline shows them. */
const timeline = (fields: Partial<Approval>) =>
  timelineOf(request(fields), false, NOW).map((step) => [
    step.label,
    step.at ?? null,
  ]);

describe('W22.4 fix: a request’s timeline states no impossible end', () => {
  it('a run in the future or at no real time has no time', () => {
    const reviewed = '2026-12-05T11:00:00Z';
    expect(
      timeline({
        status: 'executed',
        reviewed_at: reviewed,
        executed_at: '2099-01-01T00:00:00Z',
      }),
    ).toContainEqual(['Ran', null]);
    expect(
      timeline({ status: 'failed', reviewed_at: reviewed, executed_at: 'x' }),
    ).toContainEqual(['Failed', null]);
    // A real time that has come stays.
    expect(
      timeline({
        status: 'executed',
        reviewed_at: reviewed,
        executed_at: '2026-12-05T12:00:00Z',
      }),
    ).toContainEqual(['Ran', '2026-12-05T12:00:00Z']);
  });
  it('an expiry still ahead is not said as an end', () => {
    const ahead = new Date(NOW + 120_000).toISOString();
    // Never reviewed: the review step ends.
    expect(timeline({ status: 'expired', expires_at: ahead })).toContainEqual([
      'Expired',
      null,
    ]);
    // Approved, then not run in time: the run step ends.
    const steps = timeline({
      status: 'expired',
      reviewed_at: '2026-12-05T11:00:00Z',
      expires_at: ahead,
    });
    expect(steps).toContainEqual(['Approved', '2026-12-05T11:00:00Z']);
    expect(steps).toContainEqual(['Expired', null]);
  });
  it('a decision at no real time has no time', () => {
    expect(timeline({ status: 'rejected', reviewed_at: '' })).toContainEqual([
      'Rejected',
      null,
    ]);
  });
});

describe('W22.4 fix: a request’s expiry is told only when it matters', () => {
  const at = new Date(NOW + 60 * 60_000).toISOString();
  it('says nothing while there is time', () => {
    expect(expiryNews(at, NOW)).toBe('');
    expect(expiryNews(at, NOW + 54 * 60_000)).toBe('');
  });
  it('says once that under 5 minutes are left, then that it expired', () => {
    expect(expiryNews(at, NOW + 56 * 60_000)).toBe(
      'Less than 5 minutes left on this request.',
    );
    expect(expiryNews(at, NOW + 59 * 60_000)).toBe(
      'Less than 5 minutes left on this request.',
    );
    expect(expiryNews(at, NOW + 60 * 60_000)).toBe('This request has expired.');
    expect(expiryNews('not a time', NOW)).toBe('');
  });
});

describe('W22.4 fix: a result’s time column holds the longest time', () => {
  it('is wider than the 244 px that cut "… .099966 GMT+5:30"', () => {
    const result = {
      columns: [
        { name: 'created_at', type_name: 'timestamptz' },
        { name: 'day', type_name: 'date' },
      ],
      rows: [],
    } as unknown as QueryResult;
    const [time, day] = sampleWidths(result);
    expect(time).toBeGreaterThanOrEqual(280);
    expect(day).toBe(244);
  });
});
