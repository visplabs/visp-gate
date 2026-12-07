// Logic behind fixes from the 0.2.3 console sweep.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as Tooltip from '@radix-ui/react-tooltip';
import { historyState } from '../src/lib/history';
import {
  isHiddenDatabaseMessage,
  queryFailure,
} from '../src/lib/query-failure';
import { ApiError } from '../src/api/errors';
import type { HistoryEntry } from '../src/api/types';
import { HistoryTable } from '../src/features/history/history';
import { QueryFailed } from '../src/features/console/console';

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
  ...fields,
});

describe('D02: a History row says how the run ended', () => {
  it('a failed run says Failed first, never Allowed', () => {
    expect(historyState(entry({ status: 'error' }))).toEqual({
      kind: 'ended',
      ending: 'error',
      words: 'Failed',
      tone: 'danger',
    });
    expect(historyState(entry({ status: 'ok' }))).toEqual({
      kind: 'verdict',
      verdict: 'allowed',
      detail: 'Completed',
    });
  });
  it('cancelled, unknown, blocked and held keep their own states', () => {
    expect(historyState(entry({ status: 'cancelled' }))).toMatchObject({
      kind: 'ended',
      words: 'Cancelled',
      tone: 'neutral',
    });
    expect(historyState(entry({ status: 'unknown' }))).toMatchObject({
      kind: 'ended',
      words: 'Outcome unknown',
      tone: 'warning',
    });
    expect(historyState(entry({ status: 'blocked', verdict: 'deny' }))).toEqual(
      { kind: 'verdict', verdict: 'blocked', detail: null },
    );
    expect(
      historyState(entry({ status: 'blocked', verdict: 'requires_approval' })),
    ).toEqual({ kind: 'verdict', verdict: 'held', detail: null });
  });

  const table = (row: HistoryEntry, expanded = true) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <Tooltip.Provider>
          <HistoryTable
            items={[row]}
            initialExpanded={expanded ? row.id : null}
          />
        </Tooltip.Provider>
      </MemoryRouter>,
    );
  it('the expanded row says Failed before the SQL and the message', () => {
    const html = table(
      entry({ status: 'error', error: 'Target database unavailable' }),
    );
    const expanded = html.slice(html.indexOf('class="history-expanded"'));
    const failed = expanded.indexOf('data-ending="error"');
    expect(failed).toBeGreaterThan(-1);
    expect(failed).toBeLessThan(expanded.indexOf('<pre>'));
    expect(failed).toBeLessThan(
      expanded.indexOf('Target database unavailable'),
    );
    // No verdict anywhere in a failed row: it never reads as Allowed.
    expect(html).not.toContain('verdict-chip');
    // The phone line, the expanded row and the Status cell.
    expect(html.match(/data-ending="error"/g)).toHaveLength(3);
  });
  it('a cancelled, unknown or held row shows its own state when expanded', () => {
    const outcome = (row: HistoryEntry) => {
      const html = table(row);
      const start = html.indexOf('class="history-outcome"');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf('<pre>', start));
    };
    expect(
      outcome(entry({ status: 'cancelled', error: 'Query cancelled' })),
    ).toContain('data-ending="cancelled"');
    expect(outcome(entry({ status: 'unknown' }))).toContain(
      'data-ending="unknown"',
    );
    const held = outcome(
      entry({ status: 'blocked', verdict: 'requires_approval' }),
    );
    expect(held).toContain('data-verdict="held"');
    expect(held).not.toContain('data-ending');
  });
  it('a completed row adds nothing before its SQL', () => {
    expect(table(entry({ status: 'ok' }))).not.toContain('history-outcome');
  });
});

describe('D02: why a query from the console failed', () => {
  const upstream = (text: string) => new ApiError('upstream', text, 502);
  const OLD_HIDDEN =
    'Query failed (details hidden because the query touches masked data)';
  const NEW_HIDDEN =
    "Query failed. The database's message is hidden because it could contain values from masked columns. Errors about names and syntax are shown, so this one is most likely about values: check type conversions, comparisons and constraints.";

  it('recognizes both wordings of the hidden database message', () => {
    expect(isHiddenDatabaseMessage(OLD_HIDDEN)).toBe(true);
    expect(isHiddenDatabaseMessage(NEW_HIDDEN)).toBe(true);
    expect(isHiddenDatabaseMessage(NEW_HIDDEN.replace("'", '’'))).toBe(true);
    expect(isHiddenDatabaseMessage('column "created_at" does not exist')).toBe(
      false,
    );
    expect(isHiddenDatabaseMessage('Query failed')).toBe(false);
  });

  it('a hidden message never sends the person to table and column names', () => {
    for (const text of [OLD_HIDDEN, NEW_HIDDEN]) {
      const failure = queryFailure(upstream(text));
      expect(failure).toMatchObject({
        kind: 'failed',
        detail: null,
        actions: ['edit', 'policy'],
      });
      expect(failure.hint).toContain('hidden to protect masked values');
      expect(failure.hint).toContain(
        'type conversions, comparisons and constraints',
      );
      expect(failure.hint).not.toMatch(/column names|Schema/);
    }
    expect(queryFailure(upstream(NEW_HIDDEN)).hint).toContain(
      'Names and syntax are not the problem',
    );
    expect(queryFailure(upstream(OLD_HIDDEN)).hint).not.toContain(
      'Names and syntax',
    );
  });

  it("a database's own message is shown, with ways to correct the SQL", () => {
    expect(
      queryFailure(upstream('column "created_at" does not exist')),
    ).toMatchObject({
      kind: 'failed',
      title: 'The database refused the query',
      detail: 'column "created_at" does not exist',
      actions: ['edit', 'schema'],
    });
  });

  it('offers Run again only when running it again can work', () => {
    const runs = (error: unknown) =>
      queryFailure(error).actions.includes('run');
    expect(runs(upstream('Target database unavailable'))).toBe(true);
    expect(runs(upstream('Query cancelled'))).toBe(true);
    expect(runs(new ApiError('busy', 'Cluster is busy', 429))).toBe(true);
    expect(runs(new ApiError('internal', 'Internal server error', 500))).toBe(
      true,
    );
    expect(runs(upstream('column "x" does not exist'))).toBe(false);
    expect(runs(upstream(OLD_HIDDEN))).toBe(false);
    expect(
      runs(upstream('Affected row limit exceeded; transaction rolled back')),
    ).toBe(false);
    expect(runs(new ApiError('forbidden', 'Access denied', 403))).toBe(false);
  });

  it('a cancelled query is cancelled, not failed', () => {
    expect(queryFailure(upstream('Query cancelled'))).toMatchObject({
      kind: 'cancelled',
      title: 'The query was cancelled',
      detail: null,
      actions: ['run'],
    });
  });

  it('a statement timeout points at the SQL, a gateway timeout at History', () => {
    expect(queryFailure(upstream('Query timed out'))).toMatchObject({
      kind: 'failed',
      title: 'The query ran longer than the policy allows',
      actions: ['edit', 'run'],
    });
    const gateway = queryFailure(
      new ApiError('timeout', 'Request timed out', 504),
    );
    expect(gateway).toMatchObject({
      kind: 'unknown',
      actions: ['history', 'edit'],
    });
    expect(gateway.title).not.toMatch(/busy/i);
  });

  it('failures that are not about the SQL do not blame the SQL', () => {
    for (const error of [
      new ApiError('internal', 'Internal server error', 500),
      new ApiError('credentials_unreadable', 'Stored credentials …', 500),
      new ApiError('forbidden', 'Access denied', 403),
      new ApiError('something_new', 'Odd', 503),
      new TypeError('Failed to fetch'),
    ]) {
      const failure = queryFailure(error);
      expect(failure.hint).not.toMatch(/column names|Schema/);
      expect(failure.actions).not.toContain('schema');
    }
    expect(
      queryFailure(new ApiError('forbidden', 'Access denied', 403)).title,
    ).toBe('You do not have access to run this');
  });

  it('a refusal that is not about the SQL gets no SQL nudge', () => {
    for (const error of [
      new ApiError('not_found', 'Resource not found', 404),
      new ApiError('conflict', 'Resource already exists', 409),
      new ApiError('unexpected', 'Odd', 418),
    ]) {
      const failure = queryFailure(error);
      expect(failure.actions).toEqual([]);
      expect(failure.hint).toContain('not about your SQL');
      expect(failure.detail).toBe(error.message);
    }
    // A validation answer is about the SQL.
    expect(
      queryFailure(new ApiError('validation', 'SQL is too long', 400)),
    ).toMatchObject({ detail: 'SQL is too long', actions: ['edit'] });
  });

  it("the guard's decisions are verdicts, not database failures", () => {
    expect(
      queryFailure(new ApiError('query_denied', 'Query denied by policy', 422)),
    ).toMatchObject({ kind: 'blocked', detail: null, actions: ['check'] });
    // The reason is the blocking issue the analysis carries.
    expect(
      queryFailure(
        new ApiError('query_denied', 'Query denied by policy', 422, {
          issues: [
            { severity: 'warn', message: 'Reads every row' },
            { severity: 'block', message: 'Writes without WHERE are blocked' },
          ],
        }),
      ).detail,
    ).toBe('Writes without WHERE are blocked');
    expect(
      queryFailure(
        new ApiError(
          'cost_exceeded',
          'Estimated query cost exceeds policy',
          422,
        ),
      ),
    ).toMatchObject({ kind: 'blocked', actions: ['edit'] });
    expect(
      queryFailure(new ApiError('approval_required', 'Needs approval', 409)),
    ).toMatchObject({ kind: 'held', actions: ['approval'] });
  });

  it('no answer at all: the outcome is unknown, and History tells', () => {
    const failure = queryFailure(new TypeError('Failed to fetch'));
    expect(failure.kind).toBe('unknown');
    expect(failure.hint).toContain('not known whether the query ran');
    expect(failure.hint).toContain('History');
    expect(failure.actions[0]).toBe('history');
  });

  const panel = (error: unknown) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <QueryFailed
          error={error}
          clusterId="c1"
          onRun={() => undefined}
          onEdit={() => undefined}
          onSchema={() => undefined}
          onCheck={() => undefined}
          onRequest={() => undefined}
        />
      </MemoryRouter>,
    );
  it('the panel says Failed and shows the database message once', () => {
    const html = panel(upstream('column "created_at" does not exist'));
    expect(html).toContain('data-ending="error"');
    expect(html.match(/does not exist/g)).toHaveLength(1);
    expect(html).toContain('>Edit query<');
    expect(html).toContain('>Find in schema<');
    expect(html).not.toContain('Run again');
  });
  it('the panel never repeats the hidden sentence', () => {
    const html = panel(upstream(NEW_HIDDEN));
    expect(html).not.toContain('Errors about names and syntax are shown');
    expect(html).not.toContain('Find in schema');
    expect(html).toContain('>Edit query<');
  });
  it('the panel never prints a raw network error', () => {
    const html = panel(new TypeError('Failed to fetch'));
    expect(html).not.toContain('Failed to fetch');
    expect(html).toContain('data-ending="unknown"');
    expect(html).toContain('href="/history?cluster_id=c1"');
  });
  it('a cancelled query reads Cancelled, a blocked one Blocked', () => {
    expect(panel(upstream('Query cancelled'))).toContain(
      'data-ending="cancelled"',
    );
    const blocked = panel(
      new ApiError('query_denied', 'Query denied by policy', 422),
    );
    expect(blocked).toContain('data-verdict="blocked"');
    expect(blocked).not.toContain('data-ending');
  });
  it('Run again is offered only for the SQL that failed, and says why it waits', () => {
    const timedOut = upstream('Query timed out');
    const render = (props: { stale?: boolean; runBlocked?: string | null }) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <QueryFailed
            error={timedOut}
            clusterId="c1"
            onRun={() => undefined}
            onEdit={() => undefined}
            onSchema={() => undefined}
            onCheck={() => undefined}
            onRequest={() => undefined}
            {...props}
          />
        </MemoryRouter>,
      );
    expect(render({})).toMatch(/<button[^>]*>Run again</);
    const stale = render({ stale: true });
    expect(stale).not.toContain('Run again');
    expect(stale).toContain('before your edit');
    expect(stale).toContain('>Edit query<');
    const waiting = render({ runBlocked: 'Waiting for the safety check.' });
    expect(waiting).toMatch(/<button[^>]*disabled[^>]*>Run again</);
    expect(waiting).toContain('Waiting for the safety check.');
  });
});

import {
  inView,
  matchesSearch,
  viewOf,
} from '../src/lib/approval-presentation';
import type { Approval } from '../src/api/types';

const me = 'u1';
const request = (status: Approval['status'], requester = me) => ({
  status,
  requester: { id: requester, email: 'a@visp.dev', name: 'Alex' },
});

describe('D05: the approvals inbox views', () => {
  it('Done holds every request that will not run again', () => {
    for (const status of [
      'executed',
      'failed',
      'rejected',
      'withdrawn',
      'expired',
    ] as const)
      expect(inView('done', request(status), me), status).toBe(true);
    for (const status of ['pending', 'approved', 'executing'] as const)
      expect(inView('done', request(status), me), status).toBe(false);
  });
  it('a request that ran leaves Approved and is found in Done', () => {
    expect(inView('approved', request('executed'), me)).toBe(false);
    expect(inView('done', request('executed'), me)).toBe(true);
    expect(inView('mine', request('executed', 'u2'), me)).toBe(false);
    expect(inView('all', request('executed', 'u2'), me)).toBe(true);
  });
});

describe('D17: searching approvals', () => {
  const approval = {
    reason: 'Cancel test order',
    sql: "UPDATE orders SET status='cancelled' WHERE id=4242",
    requester: { id: 'u1', email: 'member@visp.dev', name: 'Jordan Lee' },
    agent: { id: 'g1', name: 'support-assistant' },
    cluster_name: 'shop-production',
  };
  it('finds the SQL as it is shown, whatever the spacing', () => {
    expect(matchesSearch(approval, "status = 'cancelled'")).toBe(true);
    expect(matchesSearch(approval, 'UPDATE   orders')).toBe(true);
    expect(matchesSearch(approval, 'WHERE id = 4242')).toBe(true);
  });
  it('finds the agent, the email and the cluster', () => {
    expect(matchesSearch(approval, 'support-assistant')).toBe(true);
    expect(matchesSearch(approval, 'member@visp')).toBe(true);
    expect(matchesSearch(approval, 'shop-production')).toBe(true);
    expect(matchesSearch(approval, 'zzzz')).toBe(false);
  });
  it('never matches across two fields', () => {
    // The SQL ends in 4242 and the name starts with Jordan.
    expect(matchesSearch(approval, '4242 jordan')).toBe(false);
    expect(matchesSearch(approval, 'leemember')).toBe(false);
  });
});

describe('D05: the view a request belongs to', () => {
  it('a running write stays with the approved ones', () => {
    expect(inView('approved', request('executing'), me)).toBe(true);
    expect(viewOf('executing')).toBe('approved');
    expect(viewOf('pending')).toBe('pending');
    for (const status of ['executed', 'rejected', 'withdrawn'] as const)
      expect(viewOf(status), status).toBe('done');
  });
});

import { historyCsv } from '../src/lib/history';

describe('D07 and D16: the History export', () => {
  const rows = (items: HistoryEntry[], names: Record<string, string> = {}) =>
    historyCsv(items, (id) => names[id]).split('\r\n');
  it('exports verdict, readable status, error, agent and task', () => {
    const csv = rows(
      [
        entry({
          status: 'error',
          error: 'column "x" does not exist',
          agent_id: 'g1',
          task: 'Find late orders',
        }),
      ],
      { g1: 'support-assistant' },
    );
    expect(csv[0]).toBe(
      '"id","cluster","user","agent_id","agent_name","task","sql","verdict","status","error","rows","duration_ms","created_at","kind","executed_by_email","approval_id"',
    );
    expect(csv[1]).toContain(
      '"g1","support-assistant","Find late orders","SELECT 1","Allowed","Failed","column ""x"" does not exist"',
    );
  });
  it('never puts an id in the name column, nor "You" for the user', () => {
    // The agent is not known (yet): its id, and an empty name.
    const [, row] = rows([entry({ agent_id: 'g9', task: 'Count orders' })]);
    expect(row).toContain('"member@visp.dev","g9","","Count orders"');
    expect(row).not.toContain('"You"');
  });
  it('neutralises formulas in the task and the agent name', () => {
    const [, row] = rows([entry({ agent_id: 'g1', task: '=HYPERLINK("x")' })], {
      g1: '+evil',
    });
    expect(row).toContain(`"'+evil","'=HYPERLINK(""x"")"`);
  });
});

import {
  actionArea,
  actionNames,
  actionScope,
  auditActionFilter,
  suggestActions,
} from '../src/lib/audit';
import { ActionFilter } from '../src/features/admin/audit-action-filter';

describe('D09: the audit action filter', () => {
  it('sends a chosen action name to the server', () => {
    const filter = auditActionFilter({ exact: ' query.execute ' });
    expect(filter.server).toBe('query.execute');
    expect(filter.prefix).toBe(false);
    expect(filter.text).toBe('query.execute');
  });
  it('matches the start of typed text in loaded events, in any case', () => {
    const filter = auditActionFilter({ start: 'Agent.tok' });
    expect(filter.server).toBeUndefined();
    expect(filter.prefix).toBe(true);
    expect(filter.matches('agent.token_create')).toBe(true);
    expect(filter.matches('agent.create')).toBe(false);
    // A whole name typed is still a start: approval.execute keeps executed.
    const typed = auditActionFilter({ start: 'approval.execute' });
    expect(typed.server).toBeUndefined();
    expect(typed.matches('approval.executed')).toBe(true);
    expect(auditActionFilter({}).server).toBeUndefined();
    expect(auditActionFilter({}).prefix).toBe(false);
    expect(auditActionFilter({ start: ' ' }).matches('anything')).toBe(true);
  });
  it('says "all events" only when all were read, and names a chosen actor', () => {
    const typed = auditActionFilter({ start: 'agent' });
    const whole = { more: false, linked: false, actor: null };
    expect(actionScope(typed, whole)).toBe(
      ' Actions that start with “agent”, among all events.',
    );
    expect(actionScope(typed, { ...whole, more: true })).toContain(
      'among the loaded events only: load more to look further.',
    );
    // A list opened from a link to an event starts at that event's page.
    const linked = actionScope(typed, { ...whole, linked: true });
    expect(linked).not.toContain('all events');
    expect(linked).toContain('newer events are not in it');
    expect(actionScope(typed, { ...whole, actor: 'Sam Chen' })).toBe(
      ' Actions that start with “agent”, among all events by Sam Chen.',
    );
    const chosen = auditActionFilter({ exact: 'agent.create' });
    expect(actionScope(chosen, whole)).toBe(
      ' Only “agent.create” events, from the whole log.',
    );
    expect(actionScope(chosen, { ...whole, linked: true })).not.toContain(
      'whole log',
    );
    expect(actionScope(auditActionFilter({}), whole)).toBe('');
  });
  it('names every group of the list, also the one with a space in it', () => {
    const html = renderToStaticMarkup(
      <ActionFilter
        value=""
        names={['query.execute', 'POST /api/v1/things']}
        onType={() => undefined}
        onPick={() => undefined}
      />,
    );
    const labels = [...html.matchAll(/aria-labelledby="([^"]*)"/g)].map(
      (match) => match[1]!,
    );
    expect(labels).toHaveLength(2);
    // An id with a space in it is read as two ids, and names nothing.
    for (const label of labels) {
      expect(label).not.toMatch(/\s/);
      expect(html).toContain(`id="${label}"`);
    }
    // The list is not a tab stop: the field moves through it.
    expect(html).toMatch(/role="listbox"[^>]*tabindex="-1"/);
  });
  it('offers known names and names seen in events, grouped by area', () => {
    const names = actionNames(['query.execute', 'POST /api/v1/things']);
    expect(names.filter((name) => name === 'query.execute')).toHaveLength(1);
    expect(names).toContain('POST /api/v1/things');
    expect(suggestActions(names, 'USER.CREATE')).toEqual([
      'user.create',
      'user.create_admin',
    ]);
    const all = suggestActions(names, '');
    expect(all.at(-1)).toBe('POST /api/v1/things');
    expect(actionArea('POST /api/v1/things')).toBe('Failed requests');
    expect(actionArea('discovery.source.create')).toBe('discovery');
    const areas = all.map(actionArea);
    // Each area is one run of names.
    expect(new Set(areas).size).toBe(
      areas.filter((area, index) => area !== areas[index - 1]).length,
    );
  });
});

import { counted, initials } from '../src/lib/utils';
import { verifyRefusal } from '../src/lib/audit';
import { testRefusal } from '../src/features/admin/notices';
import { policySummary } from '../src/lib/policy';
import { GateAnswers } from '../src/features/agents/connect';
import { ApprovalResult } from '../src/features/approvals/result';
import type { QueryResult } from '../src/api/types';
import { defaultPolicy } from '../src/api/fixtures';

describe('D25 and D28: words', () => {
  it('counts in the right form', () => {
    expect(counted(1, 'grant')).toBe('1 grant');
    expect(counted(3, 'grant')).toBe('3 grants');
    expect(counted(1200, 'query', 'queries')).toBe('1,200 queries');
    expect(counted(0, 'row')).toBe('0 rows');
  });
  it('says one database of an agent in the singular', () => {
    // The owner lost access to the agent's only database: one, not named.
    const answers = renderToStaticMarkup(
      <GateAnswers level="read" databases={[]} unseen={1} />,
    );
    expect(answers).not.toContain('1 databases');
    expect(answers).toContain('Reads on 1 database, within its row');
    expect(
      renderToStaticMarkup(
        <GateAnswers level="read" databases={[]} unseen={2} />,
      ),
    ).toContain('Reads on 2 databases, within their row');
  });
  it('says one fetched row in the singular', () => {
    const fetched = (rows: unknown[][]) =>
      renderToStaticMarkup(
        <ApprovalResult
          result={
            {
              columns: [],
              rows,
              affected_rows: null,
              truncated: false,
              elapsed_ms: 4,
              routed_to: 'primary',
            } as unknown as QueryResult
          }
        />,
      );
    expect(fetched([[1]])).toContain('1 fetched row.');
    expect(fetched([[1], [2]])).toContain('2 fetched rows.');
  });
  it('says one second in the singular when asked to wait', () => {
    const wait = (seconds: number) =>
      new ApiError('rate_limited', 'x', 429, { retry_after_seconds: seconds });
    expect(verifyRefusal(wait(1))).toBe(
      'Too many checks. Try again in 1 second.',
    );
    expect(testRefusal(wait(1))).toBe(
      'Too many test notices. Try again in 1 second.',
    );
    expect(
      policySummary({ ...defaultPolicy('development'), max_rows: 1 }),
    ).toContain('Reads return at most 1 row.');
  });
  it('upper-cases avatar initials', () => {
    expect(initials('Demo reviewer')).toBe('DR');
    expect(initials('alex')).toBe('A');
    expect(initials('  Jordan   Lee ')).toBe('JL');
    // First and last word, whole characters, one letter each.
    expect(initials('Mary Jane Watson')).toBe('MW');
    expect(initials('😀 smile')).toBe('😀S');
    expect(initials('ßen ali')).toBe('ßA');
    // A ligature is its letters; an accent written apart is kept.
    expect(initials('ﬁona x')).toBe('FX');
    expect(initials('e\u0301lodie durand')).toBe('ÉD');
    // A bracket or a quote before the name is no initial.
    expect(initials('(Contractor) Chris Poe')).toBe('CP');
    expect(initials('- -')).toBe('?');
    expect(initials('élodie durand')).toBe('ÉD');
    expect(initials('李 小龙')).toBe('李小');
    expect(initials('admin@visp.dev')).toBe('A');
    expect(initials('')).toBe('?');
    expect(initials('   ')).toBe('?');
  });
});

import { environmentPolicy, policyFieldError } from '../src/lib/policy';

describe('D26: policy values that cannot be saved say why', () => {
  const policy = environmentPolicy('production');
  it('rejects 0 rows and out-of-range limits', () => {
    expect(policyFieldError({ ...policy, max_rows: 0 }, 'max_rows')).toBe(
      'Enter a whole number from 1 to 100,000.',
    );
    expect(policyFieldError(policy, 'max_rows')).toBeNull();
    expect(
      policyFieldError(
        { ...policy, lock_timeout_ms: 20000, statement_timeout_ms: 15000 },
        'lock_timeout_ms',
      ),
    ).toBe('Make it no longer than the statement timeout.');
    expect(policyFieldError({ ...policy, max_cost: 0 }, 'max_cost')).toBe(
      'Enter a cost above 0, or leave it empty.',
    );
  });
});

import { readDateRange } from '../src/components/ui/date-range';

describe('D15: a date range read from the address', () => {
  const read = (query: string) => readDateRange(new URLSearchParams(query));
  it('applies whole days, also an open or a future range', () => {
    expect(read('from=2026-12-01&to=2026-12-04')).toEqual({
      from: '2026-12-01',
      to: '2026-12-04',
      error: null,
    });
    expect(read('to=2026-12-04')).toMatchObject({ from: '', error: null });
    expect(read('from=2099-01-01&to=2099-01-01').error).toBeNull();
    expect(read('').error).toBeNull();
  });
  it('applies nothing, and says why, when a value is not a day', () => {
    for (const query of [
      'from=garbage',
      'from=12/01/2026',
      'from=2026-12',
      'to=2026-13-45',
      'to=2026-02-30',
      'from=2026-12-01T10:00:00Z',
      'from=0026-01-02',
      'from=2026-12-01&to=nope',
    ]) {
      const range = read(query);
      expect(range, query).toMatchObject({ from: '', to: '' });
      expect(range.error, query).toContain('is not a date');
    }
    expect(read('from=garbage').error).toContain('“garbage”');
  });
  it('applies nothing, and says why, when the start is after the end', () => {
    const range = read('from=2026-12-04&to=2026-12-01');
    expect(range).toMatchObject({ from: '', to: '' });
    expect(range.error).toContain(
      'starts after it ends (2026-12-04 – 2026-12-01)',
    );
  });
});

import { auditTarget, type TargetNames } from '../src/lib/audit';
import { timeValue, zoneDates } from '../src/lib/time';

describe('D30: audit targets and time values', () => {
  const names: TargetNames = {
    cluster: new Map([['c1000000-0000', 'orders-db']]),
    user: new Map([['u1000000-0000', 'ana@visp.dev']]),
    agent: new Map([['a1000000-0000', 'support-assistant']]),
  };
  const of = (
    target_type: string | null,
    target_id: string | null,
    details = {},
  ) => auditTarget({ target_type, target_id, details }, names);
  it('names every kind of target, or gives its kind and a short id', () => {
    expect(of('cluster', 'c1000000-0000')).toEqual({
      label: 'orders-db',
      href: '/clusters/c1000000-0000',
      title: 'c1000000-0000',
    });
    expect(of('agent_login', 'c1000000-0000').label).toBe(
      'Agent login of orders-db',
    );
    expect(of('policy', 'c1000000-0000').label).toBe('Policy of orders-db');
    expect(of('agent', 'a1000000-0000').href).toBe(
      '/agents?agent=a1000000-0000',
    );
    // A deleted agent: the name its event recorded, no link.
    expect(of('agent', 'a9999999-0000', { name: 'old-bot' })).toEqual({
      label: 'old-bot',
      title: 'a9999999-0000',
    });
    expect(of('agent', 'a9999999-0000').label).toBe('Agent a9999999');
    expect(of('user', 'u1000000-0000')).toMatchObject({
      label: 'ana@visp.dev',
      href: '/users',
    });
    expect(of('user', 'u9999999-0000').label).toBe('User u9999999');
    // A deleted user (E24): the email its event recorded, no link.
    expect(of('user', 'u9999999-0000', { email: 'riley@visp.dev' })).toEqual({
      label: 'riley@visp.dev',
      title: 'u9999999-0000',
    });
    // An older event about them recorded no email (the server wrote `{}`
    // before): the email another loaded event recorded names them.
    const known: TargetNames = {
      ...names,
      recordedUser: new Map([['u9999999-0000', 'riley@visp.dev']]),
    };
    expect(
      auditTarget(
        { target_type: 'user', target_id: 'u9999999-0000', details: {} },
        known,
      ),
    ).toEqual({ label: 'riley@visp.dev', title: 'u9999999-0000' });
    // A person still in the list keeps the link.
    expect(
      auditTarget(
        { target_type: 'user', target_id: 'u1000000-0000', details: {} },
        {
          ...known,
          recordedUser: new Map([['u1000000-0000', 'other@visp.dev']]),
        },
      ),
    ).toMatchObject({ label: 'ana@visp.dev', href: '/users' });
    expect(of('approval', 'r1234567-89ab')).toEqual({
      label: 'Request r1234567',
      href: '/approvals?id=r1234567-89ab',
      title: 'r1234567-89ab',
    });
    expect(of('cluster', 'c9999999-0000').label).toBe('Cluster c9999999');
    expect(of(null, 'x1234567-0000').label).toBe('x1234567');
    expect(of('audit', null).label).toBe('Audit');
    expect(of(null, null).label).toBe('—');
  });
  it('shows a time value whole, so different values never read the same', () => {
    const a = timeValue('1999-11-02T19:58:32Z'),
      b = timeValue('2026-11-02T19:58:32Z'),
      c = timeValue('2026-11-02T19:58:55Z');
    expect(new Set([a, b, c]).size).toBe(3);
    expect(b).toMatch(/^2026-11-0[23] \d{2}:\d{2}:32 /);
    // Short and compact offsets read the same as long ones.
    expect(timeValue('2026-11-20 19:58:32.099966+00')).toBe(
      timeValue('2026-11-20T19:58:32.099966Z'),
    );
    expect(timeValue('2026-11-21 01:28:32+0530')).toBe(
      timeValue('2026-11-20T19:58:32Z'),
    );
    // Without a zone: its own clock, with its fraction of a second (W23:
    // two values a fraction apart do not read the same).
    expect(timeValue('2026-11-20 19:58:32.099966')).toBe(
      '2026-11-20 19:58:32.099966',
    );
    expect(timeValue('2026-11-20 19:58:32.5+00')).not.toBe(
      timeValue('2026-11-20 19:58:32.1+00'),
    );
    // Not a real date: shown as sent.
    expect(timeValue('2026-02-30T10:00:00Z')).toBeNull();
    expect(timeValue('2026-02-30 10:00:00')).toBeNull();
    expect(timeValue('not a time')).toBeNull();
  });
  it('names the zone dates are in', () => {
    expect(zoneDates('UTC')).toBe('UTC dates');
    // The zone's short name as this machine's runtime gives it: an offset
    // ("GMT+5:30") or an abbreviation ("UTC", "GMT", "EST").
    expect(zoneDates(undefined)).toMatch(
      /^Dates in your time zone \((GMT[+-]\d{1,2}(:\d{2})?|[A-Z]{3,5})\)$/,
    );
  });
});

import { message } from '../src/lib/utils';

describe('D21: a failed fetch in words', () => {
  it('says a failed fetch in human words', () => {
    expect(message(new TypeError('Failed to fetch'))).toBe(
      'The gateway could not be reached. Check your connection, then try again.',
    );
    expect(message(new TypeError('x is undefined'))).toBe('x is undefined');
  });
});

import { HealthBadge } from '../src/components/ui';
import { latencyText } from '../src/lib/utils';

describe('D31: a measured check never reads "0 ms"', () => {
  it('says "<1 ms" under a millisecond, whole milliseconds otherwise', () => {
    expect(latencyText(0)).toBe('<1 ms');
    expect(latencyText(0.4)).toBe('<1 ms');
    expect(latencyText(0.999)).toBe('<1 ms');
    expect(latencyText(1)).toBe('1 ms');
    expect(latencyText(1.4)).toBe('1 ms');
    expect(latencyText(186)).toBe('186 ms');
    expect(latencyText(12_345)).toBe('12,345 ms');
  });
  it('says nothing for a check that was not measured', () => {
    expect(latencyText(null)).toBeNull();
    expect(latencyText(undefined)).toBeNull();
    expect(latencyText(Number.NaN)).toBeNull();
    expect(latencyText(-1)).toBeNull();
  });
  it('the health badge shows it, or no latency at all', () => {
    expect(
      renderToStaticMarkup(<HealthBadge status="healthy" latency={0} />),
    ).toContain('&lt;1 ms');
    expect(
      renderToStaticMarkup(<HealthBadge status="down" latency={null} />),
    ).not.toContain('ms');
  });
});
