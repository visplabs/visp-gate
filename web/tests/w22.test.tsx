// W22: the non-blocking items that earlier reviews left over. Each test
// fails on the code before its fix.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as Tooltip from '@radix-ui/react-tooltip';
import { ApiError } from '../src/api/errors';
import type {
  AgentStep,
  Analysis,
  Approval,
  AuditIntegrity,
  HistoryEntry,
  Policy,
  QueryResult,
  SchemaTree,
} from '../src/api/types';
import { queryFailure } from '../src/lib/query-failure';
import { historyCsv } from '../src/lib/history';
import { HistoryTable } from '../src/features/history/history';
import { actorOfHistory } from '../src/features/overview/model';
import { nextStep } from '../src/features/approvals/decision';
import { ApprovalResult } from '../src/features/approvals/result';
import { StepRow } from '../src/features/agents/session-page';
import { analyzeDemo, preflightDemo } from '../src/api/mock-guard';
import { lastQueried } from '../src/features/clusters/collection';
import { policySummary } from '../src/lib/policy';
import { matchingOf } from '../src/lib/utils';
import { actionScope, integrityView } from '../src/lib/audit';
import { expandStar } from '../src/lib/optimize';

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
const upstream = (message: string, reason?: string) =>
  new ApiError('upstream', message, 502, reason ? { reason } : null);

describe('W22.1 a failed query reads details.reason, not the message', () => {
  it('a lock timeout says another session holds the rows', () => {
    const failure = queryFailure(
      upstream('canceling statement due to lock timeout', 'lock_timeout'),
    );
    expect(failure.title).toBe('Another session holds these rows');
    expect(failure.hint).toContain('Nothing changed');
    expect(failure.actions).toEqual(['run']);
  });
  it('a refused login is the database not being reached, with its words', () => {
    const failure = queryFailure(
      upstream('password authentication failed for user "vda"', 'unavailable'),
    );
    expect(failure.title).toBe('The database could not be reached');
    expect(failure.detail).toBe(
      'password authentication failed for user "vda"',
    );
    expect(failure.actions).toContain('health');
  });
  it('a reason wins over words that look like another failure', () => {
    // A database may say anything: its words are only shown.
    const failure = queryFailure(upstream('Query cancelled', 'database'));
    expect(failure.kind).toBe('failed');
    expect(failure.title).toBe('The database refused the query');
    expect(failure.detail).toBe('Query cancelled');
    expect(queryFailure(upstream('Query cancelled', 'cancelled')).kind).toBe(
      'cancelled',
    );
    expect(queryFailure(upstream('Query timed out', 'timeout')).title).toBe(
      'The query ran longer than the policy allows',
    );
    expect(
      queryFailure(
        upstream('Query cost could not be determined', 'cost_unknown'),
      ).title,
    ).toBe('The database could not estimate the cost');
    expect(
      queryFailure(
        upstream(
          'Affected row limit exceeded; transaction rolled back',
          'affected_row_limit',
        ),
      ).title,
    ).toBe('It would change more rows than the policy allows');
    expect(
      queryFailure(upstream('Query failed. Anything at all.', 'hidden')).hint,
    ).toContain('hidden to protect masked values');
  });
  it('an unknown reason says the query failed, with its message', () => {
    const failure = queryFailure(upstream('Something new', 'future_reason'));
    expect(failure.title).toBe('The query failed');
    expect(failure.detail).toBe('Something new');
  });
  it('an approved write over the lowered row limit says nothing ran', () => {
    const failure = queryFailure(
      new ApiError(
        'approved_above_limit',
        'The write was not run: it was approved for 40 rows, and the affected row limit is now 10',
        409,
      ),
    );
    expect(failure.title).toBe('The row limit was lowered after the approval');
    expect(failure.hint).toContain('Nothing ran');
  });
});

describe('W22.1 an approval over the lowered row limit', () => {
  it('says the limit was lowered and nothing ran', () => {
    const approval = {
      status: 'failed',
      error_code: 'approved_above_limit',
      agent: null,
      preview: null,
      reviewer: null,
      cluster_name: 'checkout-staging',
    } as Pick<
      Approval,
      | 'status'
      | 'agent'
      | 'preview'
      | 'reviewer'
      | 'error_code'
      | 'cluster_name'
    >;
    const step = nextStep(approval, {
      live: true,
      mine: true,
      admin: true,
      canExecute: false,
    });
    expect(step.title).toBe(
      'Not run: the row limit was lowered after the approval',
    );
    expect(step.detail).toContain('Nothing ran');
  });
});

describe('W22.1 History says what kind of run a row is, and who ran it', () => {
  const write = entry({
    id: 'w1',
    kind: 'approved_write',
    sql: "UPDATE users SET name = 'x' WHERE id = 1",
    user_id: 'u1',
    user_email: 'member@visp.dev',
    executed_by: 'u2',
    executed_by_email: 'admin@visp.dev',
    approval_id: 'a1',
    row_count: 2,
  });
  it('an approved write is run by the person who ran it, for its requester', () => {
    const actor = actorOfHistory(write, { agents: new Map(), me: null });
    expect(actor).toEqual({
      kind: 'human',
      name: 'admin@visp.dev',
      onBehalf: 'member@visp.dev',
    });
    // The agent asked, a person ran it: not "agent ran it".
    const agentRequest = actorOfHistory(
      { ...write, agent_id: 'g1' },
      {
        agents: new Map([['g1', { name: 'support-assistant' }]]),
        me: { id: 'u2' },
      },
    );
    expect(agentRequest).toEqual({
      kind: 'human',
      name: 'You',
      onBehalf: 'support-assistant (agent of member@visp.dev)',
    });
  });
  it('the row has a kind badge, the rows it changed, and a link to the approval', () => {
    const html = table([write], 'w1');
    expect(html).toContain('Approved write');
    expect(html).toMatch(/2<\/span>.*changed/);
    expect(html).toContain('href="/approvals?id=a1"');
    expect(html).toContain('Run by');
    const dry = table([entry({ id: 'd1', kind: 'dry_run', row_count: 3 })]);
    expect(dry).toContain('Dry run');
    expect(dry).toContain('would change');
  });
  it('CSV has the kind, who ran it and the approval', () => {
    const csv = historyCsv(
      [{ ...write, execution_kind: 'execution' }],
      () => undefined,
    ).split('\r\n');
    expect(csv[0]).toContain('kind');
    expect(csv[0]).toContain('executed_by_email');
    expect(csv[0]).toContain('approval_id');
    expect(csv[1]).toContain('approved_write');
    expect(csv[1]).toContain('admin@visp.dev');
    // The server's own word for the run, after the approval.
    expect(csv[0]).toMatch(/,"approval_id","execution_kind"$/);
    expect(csv[1]).toMatch(/,"a1","execution"$/);
  });
  it('the last query of a cluster is the viewer’s own, never a dry run', () => {
    const rows = [
      entry({ id: '1', created_at: '2026-12-01T12:00:00Z', kind: 'dry_run' }),
      entry({ id: '2', created_at: '2026-12-01T11:00:00Z', user_id: 'u9' }),
      entry({ id: '3', created_at: '2026-12-01T10:00:00Z' }),
      entry({
        id: '4',
        cluster_id: 'c2',
        created_at: '2026-12-01T09:00:00Z',
        user_id: 'u9',
        kind: 'approved_write',
        executed_by: 'u1',
      }),
    ];
    const last = lastQueried(rows, 'u1');
    expect(last.get('c1')).toBe('2026-12-01T10:00:00Z');
    expect(last.get('c2')).toBe('2026-12-01T09:00:00Z');
  });
});

describe('W22.1 a run under a millisecond reads "<1 ms", not "0 ms"', () => {
  it('in History', () => {
    const html = table([entry({ elapsed_ms: 0 })]);
    expect(html).not.toContain('>0 ms');
    expect(html).toContain('&lt;1 ms');
    expect(html).toContain('less than 1 millisecond');
  });
  it('in an approval result', () => {
    const html = renderToStaticMarkup(
      <ApprovalResult
        result={
          {
            columns: [],
            rows: [],
            affected_rows: 1,
            row_count: 0,
            truncated: false,
            elapsed_ms: 0,
            routed_to: 'primary',
            rewritten_sql: null,
          } as unknown as QueryResult
        }
      />,
    );
    expect(html).not.toContain('>0 ms');
    expect(html).toContain('&lt;1 ms');
  });
  it('in an agent session step', () => {
    const step: AgentStep = {
      n: 1,
      id: 's1',
      tool: 'run_query',
      task: 'Read',
      database: 'db',
      sql: 'SELECT 1',
      sql_truncated: false,
      verdict: 'allow',
      outcome: 'ok',
      fix: null,
      row_count: 1,
      elapsed_ms: 0,
      history_id: null,
      approval_id: null,
      created_at: '2026-01-01T00:00:00Z',
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Tooltip.Provider>
          <StepRow step={step} />
        </Tooltip.Provider>
      </MemoryRouter>,
    );
    expect(html).toContain('&lt;1 ms');
    expect(html).not.toContain('>0 ms');
  });
});

const policy = {
  max_rows: 100,
  allow_writes: true,
  require_approval_for_writes: true,
  allow_ddl: true,
  blocked_tables: [],
  masked_columns: [],
} as unknown as Policy;

describe('W22.1 the demo guard speaks like the server guard', () => {
  it('a write inside WITH is data_modifying_cte', () => {
    const analysis = analyzeDemo(
      'WITH d AS (DELETE FROM t WHERE id = 1 RETURNING id) SELECT * FROM d',
      policy,
    );
    expect(analysis.issues.map((issue) => issue.code)).toContain(
      'data_modifying_cte',
    );
    expect(analysis.verdict).toBe('deny');
  });
  it('a write after a WITH of reads is counted, with write_after_with', () => {
    const analysis = analyzeDemo(
      'WITH x AS (SELECT 1 AS id) UPDATE t SET a = 1 WHERE id IN (SELECT id FROM x)',
      policy,
    );
    const codes = analysis.issues.map((issue) => issue.code);
    expect(codes).toContain('write_after_with');
    expect(codes).not.toContain('complex_demo_sql');
    expect(analysis.verdict).toBe('requires_approval');
  });
  it('EXPLAIN ANALYZE of a write is explain_analyze_write', () => {
    const analysis = analyzeDemo(
      'EXPLAIN ANALYZE DELETE FROM t WHERE id = 1',
      policy,
    );
    expect(analysis.issues.map((issue) => issue.code)).toContain(
      'explain_analyze_write',
    );
  });
  it('a schema change on MySQL is mysql_schema_change, whatever allow_ddl says', () => {
    const analysis = analyzeDemo('CREATE TABLE t (id int)', policy, 'mysql');
    expect(analysis.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['mysql_schema_change']),
    );
    expect(analysis.verdict).toBe('deny');
    const preflight = preflightDemo(analysis, 'admin', policy);
    expect(preflight.action).toBe('edit_sql');
    expect(preflight.code).toBe('mysql_schema_change');
  });
  it('the policy summary says schema changes never run on MySQL', () => {
    expect(policySummary(policy, 'mysql')).toContain(
      'Schema changes never run on MySQL',
    );
    expect(policySummary(policy, 'postgres')).toContain('DDL is allowed');
  });
});

describe('W22.1 counts of matching rows are formatted on both sides', () => {
  it('says "1,200 matching of 1,200 loaded queries"', () => {
    expect(matchingOf(1200, 1200, 'loaded query', 'loaded queries')).toBe(
      '1,200 matching of 1,200 loaded queries',
    );
    expect(matchingOf(1, 1, 'loaded event')).toBe(
      '1 matching of 1 loaded event',
    );
  });
});

describe('W22.2 Audit wording', () => {
  it('says nothing about all events before any are loaded', () => {
    const note = actionScope(
      { text: 'approval', prefix: true },
      { more: false, linked: false, actor: null, loaded: false },
    );
    expect(note).not.toContain('all events');
    expect(note).toContain('Actions that start with “approval”');
  });
  it('one row sealed with another key is "it", not "them"', () => {
    const view = integrityView({
      head: null,
      key_id: 'k',
      sealed: 3,
      unsealed: 0,
      oldest_unsealed_at: null,
      oldest_unsealed_seconds: null,
      verification: {
        status: 'partial',
        checked_at: '2026-11-21T10:01:00Z',
        key_id: 'k',
        links: 3,
        verified: 2,
        unverifiable: [{ key_id: 'old', first_position: 1, last_position: 1 }],
        problem: null,
        running: null,
      },
    } as unknown as AuditIntegrity);
    expect(view.notes[0]).toContain('1 row of 3 was sealed');
    expect(view.notes[0]).toContain('Check it with that key');
  });
});

describe('W22.3 List columns quotes every name', () => {
  it('quotes a name MySQL 8.0 reserved, which the old list missed', () => {
    const schema = {
      schemas: [
        {
          name: 'shop',
          tables: [
            {
              name: 'members',
              kind: 'table',
              row_estimate: null,
              columns: ['id', 'groups'].map((name) => ({
                name,
                data_type: 'text',
                nullable: false,
                is_primary_key: name === 'id',
              })),
            },
          ],
        },
      ],
    } as unknown as SchemaTree;
    const sql = 'SELECT * FROM members';
    const analysis = {
      verdict: 'allow',
      risk: 'medium',
      rewritten_sql: sql,
      issues: [],
      suggestions: [{ code: 'select_star', message: 'List columns' }],
      statements: [
        {
          kind: 'select',
          sql,
          tables: ['members'],
          functions: [],
          risk: 'medium',
          issues: [],
          has_where: false,
          has_limit: false,
        },
      ],
    } as unknown as Analysis;
    expect(expandStar(sql, analysis, schema, 'mysql')).toBe(
      'SELECT `id`, `groups` FROM members',
    );
  });
});
