// W22.1 review r1: each test fails on 4235d48 (or on a mutation of it
// named in its title), and passes after the fix.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as Tooltip from '@radix-ui/react-tooltip';
import { ApiError } from '../src/api/errors';
import { createMockTransport } from '../src/api/mock';
import type {
  Approval,
  HistoryEntry,
  Page,
  Policy,
  QueryResult,
  User,
} from '../src/api/types';
import { queryFailure } from '../src/lib/query-failure';
import { historyCsv, historyState } from '../src/lib/history';
import { verdictOfHistory } from '../src/lib/verdict';
import { HistoryTable } from '../src/features/history/history';
import { actorOfHistory } from '../src/features/overview/model';
import { ApprovalResult } from '../src/features/approvals/result';
import { Results } from '../src/features/console/results';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const entry = (fields: Partial<HistoryEntry>): HistoryEntry => ({
  id: 'h1',
  cluster_id: 'c1',
  cluster_name: 'shop-production',
  user_id: 'u1',
  user_email: 'member@visp.dev',
  sql: 'SELECT 1',
  verdict: 'allow',
  status: 'ok',
  row_count: 1,
  elapsed_ms: 3,
  error: null,
  created_at: '2026-12-01T10:00:00Z',
  agent_id: null,
  task: null,
  kind: 'query',
  approval_id: null,
  executed_by: null,
  executed_by_email: null,
  ...fields,
});
const table = (items: HistoryEntry[], expanded: string | null = null) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <Tooltip.Provider>
        <HistoryTable items={items} initialExpanded={expanded} />
      </Tooltip.Provider>
    </MemoryRouter>,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, ' ');
const upstream = (message: string, reason?: string) =>
  new ApiError('upstream', message, 502, reason ? { reason } : null);
/** A CSV file as rows of fields (quoted fields, "" inside). */
function parseCsv(csv: string): string[][] {
  return csv.split('\r\n').map((line) => {
    const fields: string[] = [];
    let field = '',
      quoted = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i]!;
      if (quoted) {
        if (char === '"' && line[i + 1] === '"') {
          field += '"';
          i++;
        } else if (char === '"') quoted = false;
        else field += char;
      } else if (char === '"') quoted = true;
      else if (char === ',') {
        fields.push(field);
        field = '';
      } else field += char;
    }
    fields.push(field);
    return fields;
  });
}

/** An approved write the lowered row limit stopped: nothing ran, nothing
 * is held. */
const stopped = entry({
  id: 's1',
  kind: 'approved_write',
  status: 'blocked',
  verdict: 'requires_approval',
  sql: "UPDATE users SET name = 'x' WHERE id = 1",
  executed_by: 'u2',
  executed_by_email: 'admin@visp.dev',
  approval_id: 'a1',
  row_count: 0,
  elapsed_ms: null,
  error:
    'The write was not run: it was approved for 2 rows, and the affected row limit is now 1',
});

describe('W22.1-r1 finding 1: an approved write the row limit stopped', () => {
  it('reads Not run, never Held', () => {
    expect(verdictOfHistory(stopped)).toBeUndefined();
    expect(historyState(stopped)).toMatchObject({ kind: 'not_run' });
    const html = text(table([stopped], 's1'));
    expect(html).toContain('Not run');
    expect(html).not.toContain('Held');
  });
  it('never says it was run by anyone', () => {
    const html = text(table([stopped], 's1'));
    expect(html).not.toContain('Run by');
    expect(html).toContain('Tried by');
  });
  it('a write that waits for approval is still held', () => {
    expect(
      verdictOfHistory(
        entry({ status: 'blocked', verdict: 'requires_approval' }),
      ),
    ).toBe('held');
  });
});

describe('W22.1-r1 finding 3: tests that prove their claim', () => {
  it('CSV: each value is under its own header', () => {
    const write = entry({
      id: 'w1',
      kind: 'approved_write',
      agent_id: 'g1',
      task: 'Rename',
      user_email: 'member@visp.dev',
      executed_by: 'u2',
      executed_by_email: 'admin@visp.dev',
      approval_id: 'a1',
      execution_kind: 'execution',
      row_count: 2,
      elapsed_ms: 7,
    });
    const [header, row] = parseCsv(
      historyCsv([write], () => 'support-assistant'),
    );
    const value = Object.fromEntries(
      header!.map((name, index) => [name, row![index]]),
    );
    expect(value).toMatchObject({
      id: 'w1',
      cluster: 'shop-production',
      user: 'member@visp.dev',
      agent_id: 'g1',
      agent_name: 'support-assistant',
      task: 'Rename',
      verdict: 'Allowed',
      status: 'Completed',
      rows: '2',
      duration_ms: '7',
      kind: 'approved_write',
      executed_by_email: 'admin@visp.dev',
      approval_id: 'a1',
      execution_kind: 'execution',
    });
  });
  it('an unknown reason is not read from the message', () => {
    // "Query timed out" would be a timeout without a reason.
    const failure = queryFailure(upstream('Query timed out', 'pool_gone'));
    expect(failure.title).not.toBe(
      'The query ran longer than the policy allows',
    );
    expect(failure.detail).toBe('Query timed out');
  });
  it('console results: a run under a millisecond reads "<1 ms"', () => {
    const result = {
      query_id: 'q1',
      columns: [],
      rows: [],
      row_count: 0,
      truncated: false,
      affected_rows: null,
      elapsed_ms: 0.4,
      executed_sql: 'SELECT 1',
      routed_to: 'replica',
      analysis: { verdict: 'allow', issues: [] },
    } as unknown as QueryResult;
    const html = text(renderToStaticMarkup(<Results result={result} />));
    expect(html).toContain('&lt;1 ms');
    expect(html).not.toContain('0.4 ms');
  });
});

describe('W22.1-r1 the demo server', () => {
  async function admin() {
    const api = createMockTransport({ delay: 0 });
    await api<{ user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'admin@visp.dev',
        password: 'demo-password',
      }),
    });
    return api;
  }
  const post = (body: unknown = {}): RequestInit => ({
    method: 'POST',
    body: JSON.stringify(body),
  });
  it('answers 409 approved_above_limit when the limit went below the approval', async () => {
    const api = await admin();
    const request = id(810); // an agent's request on checkout-staging
    const approval = await api<Approval>(
      `/approvals/${request}/preview`,
      post(),
    );
    expect(approval.preview?.affected_rows).toBeGreaterThan(1);
    await api(`/approvals/${request}/approve`, post());
    const cluster = approval.cluster_id;
    const policy = await api<Policy>(`/clusters/${cluster}/policy`);
    await api(`/clusters/${cluster}/policy`, {
      method: 'PUT',
      body: JSON.stringify({ ...policy, max_affected_rows: 1 }),
    });
    await expect(
      api(`/approvals/${request}/execute`, post()),
    ).rejects.toMatchObject({ code: 'approved_above_limit', status: 409 });
    const { items } = await api<Page<HistoryEntry>>(
      '/history?kind=approved_write&limit=1',
    );
    expect(items[0]).toMatchObject({
      approval_id: request,
      status: 'blocked',
      verdict: 'requires_approval',
    });
  });
  it('records a dry run for a previewed request, with the server’s task text', async () => {
    const api = await admin();
    const staging = (
      await api<{ items: { id: string; name: string }[] }>('/clusters')
    ).items.find((cluster) => cluster.name === 'checkout-staging')!;
    const sql = "UPDATE users SET name = 'Dry' WHERE id = 1";
    await api<Approval>(
      '/approvals',
      post({ cluster_id: staging.id, sql, reason: 'test' }),
    );
    const { items } = await api<Page<HistoryEntry>>(
      '/history?kind=dry_run&limit=1',
    );
    expect(items[0]).toMatchObject({
      sql,
      kind: 'dry_run',
      task: 'Dry run, rolled back',
    });
  });
  it('refuses an unknown kind with the server’s words', async () => {
    const api = await admin();
    await expect(api('/history?kind=bogus')).rejects.toMatchObject({
      status: 400,
      message: 'Invalid history kind',
    });
  });
});

describe('W22.1-r1 manager decisions', () => {
  it('NB1: an unknown reason does not ask to correct the SQL', () => {
    const failure = queryFailure(upstream('Something new', 'pool_gone'));
    expect(failure.hint).not.toMatch(/correct the SQL/i);
    expect(failure.detail).toBe('Something new');
  });
  it('NB2: only a refused login blames the stored login', () => {
    expect(
      queryFailure(upstream('sorry, too many clients already', 'unavailable'))
        .hint,
    ).not.toMatch(/stored login/);
    expect(
      queryFailure(
        upstream(
          'password authentication failed for user "vda"',
          'unavailable',
        ),
      ).hint,
    ).toMatch(/stored login/);
  });
  it('NB3: your own agent is "your agent"', () => {
    const actor = actorOfHistory(
      entry({
        kind: 'approved_write',
        agent_id: 'g1',
        user_id: 'u1',
        executed_by: 'u2',
        executed_by_email: 'admin@visp.dev',
      }),
      {
        agents: new Map([['g1', { name: 'support-assistant' }]]),
        me: { id: 'u1' },
      },
    );
    expect(actor).toMatchObject({ onBehalf: 'support-assistant (your agent)' });
  });
  it('NB4: a missing duration leaves no stray words or dots', () => {
    const result = {
      query_id: 'q1',
      columns: [],
      rows: [],
      row_count: 0,
      truncated: false,
      affected_rows: 2,
      elapsed_ms: null,
      executed_sql: 'UPDATE t SET a = 1',
      routed_to: 'primary',
      analysis: { verdict: 'allow', issues: [] },
    } as unknown as QueryResult;
    const approval = text(
      renderToStaticMarkup(<ApprovalResult result={result} />),
    ).replace(/\s+/g, ' ');
    expect(approval).toContain('On the primary.');
    expect(approval).not.toMatch(/ on the primary/);
    const results = text(
      renderToStaticMarkup(<Results result={{ ...result, elapsed_ms: NaN }} />),
    ).replace(/\s+/g, ' ');
    expect(results).toMatch(/0 rows fetched\s*Routed/);
    const history = text(table([entry({ elapsed_ms: -1 })]));
    expect(history).toContain('—');
  });
});
