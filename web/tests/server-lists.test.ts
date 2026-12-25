// The lists the server filters: what the console asks for, what it trims,
// and the demo transport, which must answer as the server does.
import { describe, expect, it } from 'vitest';
import { createMockTransport } from '../src/api/mock';
import type {
  Approval,
  ApprovalPage,
  AuditEvent,
  HistoryEntry,
  Page,
} from '../src/api/types';
import {
  inDateRange,
  serverDateRange,
  startReached,
} from '../src/components/ui/date-range';
import { VIEW_STATUS } from '../src/lib/approval-presentation';

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  body: JSON.stringify(body),
});
async function admin() {
  const transport = createMockTransport({ delay: 0 });
  const api = <T>(path: string, init?: RequestInit) =>
    transport(path, init) as Promise<T>;
  await api(
    '/auth/login',
    post({ email: 'admin@visp.dev', password: 'demo-password' }),
  );
  return api;
}

/** Whether the server, which reads `from` and `to` as whole UTC days, would
 * list a row of that moment. */
const listed = (moment: number, range: { from?: string; to?: string }) => {
  const day = new Date(moment).toISOString().slice(0, 10);
  return (!range.from || day >= range.from) && (!range.to || day <= range.to);
};

describe('a day range in the person’s time zone', () => {
  // The first and the last moment of 5 December there, in UTC.
  const zones = [
    ['Pacific/Kiritimati', '2026-12-04T10:00:00Z', '2026-12-05T09:59:59Z'],
    ['Etc/GMT+12', '2026-12-05T12:00:00Z', '2026-12-06T11:59:59Z'],
    ['Asia/Kolkata', '2026-12-04T18:30:00Z', '2026-12-05T18:29:59Z'],
    ['America/New_York', '2026-12-05T05:00:00Z', '2026-12-06T04:59:59Z'],
    ['UTC', '2026-12-05T00:00:00Z', '2026-12-05T23:59:59Z'],
  ] as const;
  it.each(zones)('%s: keeps exactly the day, at both edges', (zone, a, b) => {
    const day = '2026-12-05';
    const range = serverDateRange(day, day);
    expect(range).toEqual({ from: '2026-12-04', to: '2026-12-06' });
    const first = Date.parse(a),
      last = Date.parse(b);
    for (const [moment, inside] of [
      [first - 1000, false],
      [first, true],
      [last, true],
      [last + 1000, false],
    ] as const) {
      const value = new Date(moment).toISOString();
      expect(inDateRange(value, day, day, zone), value).toBe(inside);
      // The server sends every row of the day.
      if (inside) expect(listed(moment, range), value).toBe(true);
    }
  });
  it('holds the whole day when the clocks change on it', () => {
    // 1 November 2026 has 25 hours in New York, 8 March 2026 has 23.
    for (const [day, start, hours] of [
      ['2026-11-01', '2026-11-01T04:00:00Z', 25],
      ['2026-03-08', '2026-03-08T05:00:00Z', 23],
    ] as const) {
      const range = serverDateRange(day, day);
      const first = Date.parse(start),
        end = first + hours * 3_600_000;
      const zone = 'America/New_York';
      const held = (moment: number) =>
        inDateRange(new Date(moment).toISOString(), day, day, zone);
      expect(held(first - 1)).toBe(false);
      expect(held(end)).toBe(false);
      for (const moment of [first, end - 1]) {
        expect(held(moment)).toBe(true);
        expect(listed(moment, range)).toBe(true);
      }
    }
  });
  it('leaves an open end open, and one past the calendar', () => {
    expect(serverDateRange('', '')).toEqual({});
    expect(serverDateRange('2026-01-01', '')).toEqual({ from: '2025-12-31' });
    expect(serverDateRange('', '2024-02-28')).toEqual({ to: '2024-02-29' });
    expect(serverDateRange('1000-01-01', '9999-12-31')).toEqual({});
  });
  it('stops at a row before the first day there, never at one on it', () => {
    const rows = (created_at: string) => [
      { created_at: '2026-12-06T00:00:00Z' },
      { created_at },
    ];
    const zone = 'America/New_York';
    // Still 5 December in New York, though 6 December has begun in UTC.
    expect(startReached(rows('2026-12-05T05:00:00Z'), '2026-12-05', zone)).toBe(
      false,
    );
    expect(startReached(rows('2026-12-05T04:59:59Z'), '2026-12-05', zone)).toBe(
      true,
    );
    expect(startReached(rows('2026-12-05T04:59:59Z'), '', zone)).toBe(false);
    expect(startReached([], '2026-12-05', zone)).toBe(false);
    // No time to compare: the pages go on.
    expect(startReached(rows('not a time'), '2026-12-05', zone)).toBe(false);
  });
});

describe('the demo server lists as the server does', () => {
  it('approvals: one status or several, and a count for every view', async () => {
    const api = await admin();
    const all = await api<ApprovalPage>('/approvals?limit=100');
    const { counts, items } = all;
    expect(items).toHaveLength(counts.all);
    for (const view of ['pending', 'approved', 'done'] as const) {
      const statuses = VIEW_STATUS[view]!;
      const list = await api<ApprovalPage>(
        `/approvals?limit=100&status=${statuses}`,
      );
      expect(list.items.map((row) => row.id)).toEqual(
        items
          .filter((row) => statuses.split(',').includes(row.status))
          .map((row) => row.id),
      );
      // The counts are of the selection, whatever view was asked for.
      expect(list.counts).toEqual(counts);
      expect(list.items).toHaveLength(
        view === 'approved' ? counts.approved + counts.executing : counts[view],
      );
    }
    expect(
      counts.pending + counts.approved + counts.executing + counts.done,
    ).toBe(counts.all);
    await expect(
      api('/approvals?status=pending,finished'),
    ).rejects.toMatchObject({ status: 400, code: 'validation' });
  });
  it('approvals: the counts follow the search', async () => {
    const api = await admin();
    const { items } = await api<Page<Approval>>('/approvals?limit=100');
    const reason = items[0]!.reason;
    const found = await api<ApprovalPage>(
      `/approvals?limit=100&status=rejected&q=${encodeURIComponent(reason)}`,
    );
    expect(found.counts.all).toBe(
      items.filter((row) =>
        [
          row.reason,
          row.sql,
          row.requester.name,
          row.requester.email,
          row.cluster_name,
        ].some((text) => text.toLowerCase().includes(reason.toLowerCase())),
      ).length,
    );
  });
  it('history and audit: from and to are whole UTC days, both included', async () => {
    const api = await admin();
    for (const list of ['history', 'audit'] as const) {
      const { items } = await api<Page<HistoryEntry | AuditEvent>>(
        `/${list}?limit=200`,
      );
      const day = items.at(-1)!.created_at.slice(0, 10);
      const found = await api<Page<HistoryEntry | AuditEvent>>(
        `/${list}?limit=200&from=${day}&to=${day}`,
      );
      expect(found.items.length).toBeGreaterThan(0);
      expect(found.items.map((row) => row.created_at.slice(0, 10))).toEqual(
        found.items.map(() => day),
      );
      for (const wrong of ['from=2026-02-30', 'from=2026-12-05&to=2026-12-04'])
        await expect(
          api(`/${list}?${wrong}`),
          `${list} ${wrong}`,
        ).rejects.toMatchObject({ status: 400 });
    }
    for (const wrong of ['window=7d', 'status=held'])
      await expect(api(`/history?${wrong}`), wrong).rejects.toMatchObject({
        status: 400,
      });
  });
});
