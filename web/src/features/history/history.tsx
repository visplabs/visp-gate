import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronDown, Terminal } from 'lucide-react';
import type { Agent, Cluster, HistoryEntry, Page, User } from '../../api/types';
import { params, request } from '../../api/client';
import { useResource } from '../../lib/query';
import { useUser } from '../auth/session';
import {
  ActorBadge,
  Badge,
  Button,
  Duration,
  Empty,
  ErrorPanel,
  Picker,
  Skeleton,
  EnvBadge,
  NotRunBadge,
  RunEndingBadge,
  VerdictChip,
} from '../../components/ui';
import { actorOfHistory } from '../overview/model';
import {
  historyCsv,
  historyState,
  kindLabel,
  triedOnly,
  rowsLabel,
  runStatusWords,
} from '../../lib/history';
import {
  DateRange,
  inDateRange,
  readDateRange,
  serverDateRange,
  startReached,
} from '../../components/ui/date-range';
import { RelativeTime, useToday } from '../../components/ui/time';
import { download, latencyText, matchingOf } from '../../lib/utils';
import { statementSummary } from '../../lib/activity';
import { dayKey, dayLabel, noonOf, zoneDates } from '../../lib/time';
import { SqlPreview } from '../../components/ui/sql-preview';
import { useClearFilters } from '../../lib/filters';
/** Who ran a row: an agent for its owner, or a person ("You" for oneself),
 * who for an approved write ran it for its requester. */
function Who({
  entry,
  agents,
  me,
}: {
  entry: HistoryEntry;
  agents: ReadonlyMap<string, Pick<Agent, 'name'>>;
  me: string | undefined;
}) {
  const actor = actorOfHistory(entry, { agents, me: me ? { id: me } : null });
  if (actor.kind === 'agent')
    return (
      <span
        className="history-who"
        title={actor.name ? `${actor.name}, for ${actor.owner}` : undefined}
      >
        <ActorBadge kind="agent" name={actor.name} />
        <span className="history-owner">for {actor.owner}</span>
      </span>
    );
  return actor.onBehalf ? (
    <span
      className="history-who"
      title={`${actor.name}, for ${actor.onBehalf}`}
    >
      <span className="muted">{actor.name}</span>
      <span className="history-owner">for {actor.onBehalf}</span>
    </span>
  ) : (
    <span className="muted">{actor.name}</span>
  );
}
/** The Status cell: the gate's verdict and how the run ended, or first of
 * all that it failed. */
function Status({ entry }: { entry: HistoryEntry }) {
  const state = historyState(entry);
  if (state.kind === 'ended') return <RunEndingBadge ending={state.ending} />;
  if (state.kind === 'not_run') return <NotRunBadge />;
  return (
    <>
      <VerdictChip verdict={state.verdict} />
      {state.detail && <small className="muted">{state.detail}</small>}
    </>
  );
}
/** A run that did not end with rows: it failed, was cancelled, has no
 * known outcome, or the gate refused or held it. */
const notCompleted = (entry: HistoryEntry) =>
  entry.status !== 'ok' && entry.status !== 'running';
/** Bring a linked row into view: all of it when it fits, else its top just
 * under the top bar (the page's scroll padding). */
function bringIntoView(row: HTMLElement) {
  const scroller = row.closest<HTMLElement>('main') ?? document.documentElement;
  const padding = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
  const fits = row.offsetHeight <= scroller.clientHeight - 2 * padding;
  row.scrollIntoView?.({ block: fits ? 'center' : 'start' });
}
export function HistoryTable({
  items,
  showUser = true,
  initialExpanded: linked = null,
  entryLinks = {},
  clusters = [],
  agents = new Map(),
  settled = true,
  filtered = false,
  more = false,
  onClearFilters,
}: {
  items: HistoryEntry[];
  showUser?: boolean;
  /** The query a link points at (`?entry=`): it opens, and on arrival it
   * is brought into view and focused. */
  initialExpanded?: string | null;
  entryLinks?: Record<string, string>;
  clusters?: Cluster[];
  agents?: ReadonlyMap<string, Pick<Agent, 'name'>>;
  /** Filters are set: an empty table says so and offers to clear them. */
  filtered?: boolean;
  /** Older rows are not loaded yet: an empty table is not the answer. */
  more?: boolean;
  onClearFilters?: () => void;
  /** Everything that changes the rows' height has loaded (the agents'
   * names): a linked row is brought into view only then, so it does not
   * move away again. */
  settled?: boolean;
}) {
  const me = useUser()?.id;
  // Day headings follow the clock past midnight.
  const today = useToday();
  const [expanded, setExpanded] = useState<string | null>(linked);
  const clusterById = useMemo(
    () => new Map(clusters.map((cluster) => [cluster.id, cluster])),
    [clusters],
  );
  // A link to one query opens it. Arriving by the link (a new page, or a
  // link from elsewhere) also brings its row into view and focuses it,
  // once, as soon as the row is loaded (it may come with Load more). A
  // "Link to query" used on this page only puts the link in the address:
  // the screen and the focus stay where the person is. The render only
  // reads `inPage` (React may render twice, or start a render again); it
  // is set by the click and cleared once the new address is on screen.
  const [arrival, setArrival] = useState<string | null>(linked);
  const inPage = useRef<string | null>(null);
  const [seen, setSeen] = useState(linked);
  if (linked !== seen) {
    setSeen(linked);
    const arrives = !!linked && linked !== inPage.current;
    // The address names another query now, or none: an arrival that still
    // waited for its row is over, and the row will not open when it comes.
    if (arrives) setExpanded(linked);
    else if (arrival && expanded === arrival) setExpanded(null);
    setArrival(arrives ? linked : null);
  }
  useEffect(() => {
    // Only the link that was used: a later one may be marked already.
    if (inPage.current === linked) inPage.current = null;
  }, [linked]);
  // The row of an arrival has come (it may come with Load more): it opens,
  // whatever was opened by hand while it was not loaded.
  if (
    arrival &&
    linked === seen &&
    expanded !== arrival &&
    items.some((row) => row.id === arrival)
  )
    setExpanded(arrival);
  useEffect(() => {
    if (!arrival || !settled) return;
    const row = document.querySelector<HTMLElement>(
      `tr[data-entry="${CSS.escape(arrival)}"]`,
    );
    if (!row) return;
    setArrival(null);
    bringIntoView(row);
    row
      .querySelector<HTMLElement>('button[aria-expanded]')
      ?.focus({ preventScroll: true });
  }, [arrival, settled, items, expanded]);
  // Who ran each row, as its own column at every width: an administrator
  // sees everyone's queries; a member sees their own and their agents'.
  // The column stays whether or not a loaded row was an agent's.
  const columns = 8;
  const who = showUser ? 'User' : 'Who';
  if (!items.length)
    return filtered ? (
      <Empty
        title={
          more
            ? 'No matches in the loaded queries yet'
            : 'No queries match these filters'
        }
        description={
          more
            ? 'Load more to look in older queries, or clear the filters.'
            : 'Change or clear the filters to see more queries.'
        }
        action={
          onClearFilters && (
            <Button onClick={onClearFilters}>Clear filters</Button>
          )
        }
      />
    ) : (
      <Empty
        title="No queries yet"
        description="Run a guarded query from the console to see it here."
        action={
          <Link className="button secondary" to="/console">
            Open console
          </Link>
        }
      />
    );
  return (
    <div className="table-wrap">
      {/* Up to 900 px each row is a card: its cells name themselves. */}
      <table className="history-table phone-cards" aria-label="Queries">
        <thead>
          <tr>
            <th>Query</th>
            <th>Cluster</th>
            <th>{who}</th>
            <th>Status</th>
            <th>Rows</th>
            <th>Duration</th>
            <th>Time</th>
            <th>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((entry, index) => {
            const entryCluster = clusterById.get(entry.cluster_id);
            return (
              <Fragment key={entry.id}>
                {(index === 0 ||
                  dayKey(items[index - 1]!.created_at) !==
                    dayKey(entry.created_at)) && (
                  <tr className="day-heading">
                    <th colSpan={columns} scope="colgroup">
                      {dayLabel(entry.created_at, today)}
                    </th>
                  </tr>
                )}
                <tr
                  data-entry={entry.id}
                  data-linked={entry.id === linked || undefined}
                >
                  <td className="sql-preview">
                    <button
                      type="button"
                      onClick={() =>
                        setExpanded(expanded === entry.id ? null : entry.id)
                      }
                      aria-expanded={expanded === entry.id}
                      aria-controls={
                        expanded === entry.id
                          ? `history-expanded-${entry.id}`
                          : undefined
                      }
                    >
                      <span>
                        {/* On a phone the Status column is off to the
                            side: say how a run ended before its SQL. */}
                        {notCompleted(entry) && (
                          <span className="history-phone-status">
                            <Status entry={entry} />
                          </span>
                        )}
                        {kindLabel(entry.kind) && (
                          <Badge className="history-kind">
                            {kindLabel(entry.kind)}
                          </Badge>
                        )}
                        <span className="sql-summary">
                          {statementSummary(entry.sql)}
                        </span>
                        <SqlPreview sql={entry.sql} />
                        {/* On a phone the Who column is off to the side:
                            a row that is not the viewer's own query says
                            who ran it, before its task. */}
                        {(entry.agent_id ||
                          entry.user_id !== me ||
                          entry.kind === 'approved_write') && (
                          <span className="history-phone-who">
                            <Who entry={entry} agents={agents} me={me} />
                          </span>
                        )}
                        {entry.task && (
                          <span className="history-task" title={entry.task}>
                            {entry.task}
                          </span>
                        )}
                      </span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </button>
                    {expanded === entry.id && (
                      <div
                        className="history-expanded"
                        id={`history-expanded-${entry.id}`}
                      >
                        {notCompleted(entry) && (
                          <div className="history-outcome">
                            <Status entry={entry} />
                            {entry.error && (
                              <p className="history-error">{entry.error}</p>
                            )}
                          </div>
                        )}
                        {/* Who ran it and why, in full: the row shows the
                            task cut to its width. */}
                        <div className="history-ran-by">
                          {/* Who ran it, or who tried: a write the gateway
                              did not run was run by nobody. */}
                          {entry.kind === 'approved_write' && (
                            <span className="muted">
                              {triedOnly(entry) ? 'Tried by' : 'Run by'}
                            </span>
                          )}
                          <Who entry={entry} agents={agents} me={me} />
                          {entry.task && (
                            <p className="history-task-full">
                              <span className="muted">Task: </span>
                              {entry.task}
                            </p>
                          )}
                        </div>
                        <pre>{entry.sql}</pre>
                        {!notCompleted(entry) && entry.error && (
                          <p className="history-error">{entry.error}</p>
                        )}
                        <div className="history-expanded-actions">
                          {entry.approval_id && (
                            <Link
                              className="button secondary"
                              to={`/approvals?id=${entry.approval_id}`}
                            >
                              Open the approval
                            </Link>
                          )}
                          <Link
                            className="button secondary"
                            to={
                              entryLinks[entry.id] ??
                              `/history?cluster_id=${entry.cluster_id}&entry=${entry.id}`
                            }
                            onClick={(event) => {
                              // A click that opens another tab or window
                              // does not change this page's address.
                              if (
                                event.button === 0 &&
                                !event.metaKey &&
                                !event.ctrlKey &&
                                !event.shiftKey &&
                                !event.altKey
                              )
                                inPage.current = entry.id;
                            }}
                          >
                            Link to query
                          </Link>
                          <Link
                            className="button secondary"
                            to={`/console?cluster_id=${entry.cluster_id}&sql=${encodeURIComponent(entry.sql)}`}
                          >
                            <Terminal size={13} />
                            Open in console
                          </Link>
                        </div>
                      </div>
                    )}
                  </td>
                  <td data-label="Cluster">
                    <Link to={`/clusters/${entry.cluster_id}`}>
                      {entry.cluster_name}
                    </Link>
                    {entryCluster && (
                      <small>
                        <EnvBadge environment={entryCluster.environment} />
                      </small>
                    )}
                  </td>
                  <td data-label={who} className="history-who-cell">
                    <Who entry={entry} agents={agents} me={me} />
                  </td>
                  <td data-label="Status" className="history-status-cell">
                    <Status entry={entry} />
                  </td>
                  <td data-label="Rows" className="numeric">
                    {entry.row_count === null ? (
                      '—'
                    ) : (
                      <>
                        <span>{entry.row_count.toLocaleString()}</span>
                        {rowsLabel(entry.kind) && (
                          <small className="muted history-rows-kind">
                            {rowsLabel(entry.kind)}
                          </small>
                        )}
                      </>
                    )}
                  </td>
                  <td data-label="Duration" className="numeric muted">
                    {latencyText(entry.elapsed_ms) ? (
                      <Duration ms={entry.elapsed_ms} />
                    ) : (
                      '—'
                    )}
                  </td>
                  <td data-label="Time" className="muted nowrap">
                    <RelativeTime value={entry.created_at} />
                  </td>
                  <td className="card-actions">
                    <Link
                      aria-label="Open query in console"
                      to={`/console?cluster_id=${entry.cluster_id}&sql=${encodeURIComponent(entry.sql)}`}
                    >
                      <Terminal size={15} />
                    </Link>
                  </td>
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
/** The kinds of run the server can filter by (`GET /history?kind=`), with
 * the words the filter says. */
const KINDS: { value: NonNullable<HistoryEntry['kind']>; label: string }[] = [
  { value: 'query', label: 'Queries' },
  { value: 'dry_run', label: 'Dry runs' },
  { value: 'approved_write', label: 'Approved writes' },
];
export function HistoryPage() {
  const [searchParams, setSearchParams] = useSearchParams(),
    user = useUser();
  const cluster = searchParams.get('cluster_id') ?? 'all',
    status = searchParams.get('status') ?? 'all',
    actor = searchParams.get('user_id') ?? 'all',
    // A kind the server does not know is not sent: all kinds.
    kind =
      KINDS.find((known) => known.value === searchParams.get('kind'))?.value ??
      'all',
    // The dates the address asks for, when they are a range at all.
    { from, to, error: rangeError } = readDateRange(searchParams),
    // The one window the server knows; the Overview's counts link to it.
    windowFilter = searchParams.get('window') === '24h' ? '24h' : undefined,
    entry = searchParams.get('entry'),
    cursor = searchParams.get('cursor');
  // The page the list starts on (`?cursor=`, for a linked query past the
  // first page). It follows the address, with one exception (below).
  const [startCursor, setStartCursor] = useState(cursor);
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === 'all' || !value) next.delete(key);
    else next.set(key, value);
    if (key === 'from' || key === 'to') next.delete('window');
    next.delete('cursor');
    next.delete('entry');
    setStartCursor(null);
    setSearchParams(next, { replace: true });
  };
  const setCluster = (value: string) => update('cluster_id', value),
    setStatus = (value: string) => update('status', value),
    setActor = (value: string) => update('user_id', value),
    setKind = (value: string) => update('kind', value);
  const clusters = useResource<{ items: Cluster[] }>('/clusters'),
    users = useResource<{ items: User[] }>(
      '/users',
      user?.org_role === 'admin',
    );
  const filter = {
    ...serverDateRange(from, to),
    window: windowFilter,
    cluster_id: cluster === 'all' ? undefined : cluster,
    status: status === 'all' ? undefined : status,
    user_id: actor === 'all' ? undefined : actor,
    kind: kind === 'all' ? undefined : kind,
  };
  const query = useInfiniteQuery({
    queryKey: ['api', 'history', filter, startCursor],
    staleTime: 0,
    queryFn: ({ pageParam, signal }) =>
      request<{ items: HistoryEntry[]; next_cursor: string | null }>(
        `/history${params({ ...filter, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: startCursor,
    // Older pages than the range's first day hold nothing to show.
    getNextPageParam: (page) =>
      startReached(page.items, from)
        ? undefined
        : (page.next_cursor ?? undefined),
  });
  // The address changed: another link, Back, History in the sidebar. The
  // list starts where the address now says. Only a "Link to query" used
  // on this page leaves the rows as they are: it names the page that its
  // row is already on.
  const address = searchParams.toString();
  const [seenAddress, setSeenAddress] = useState(address);
  if (address !== seenAddress) {
    setSeenAddress(address);
    const at =
      query.data?.pages.findIndex((page) =>
        page.items.some((row) => row.id === entry),
      ) ?? -1;
    if (at < 0 || (query.data?.pageParams[at] ?? null) !== cursor)
      setStartCursor(cursor);
  }
  const loaded = useMemo(
      () => query.data?.pages.flatMap((page) => page.items) ?? [],
      [query.data],
    ),
    items = useMemo(
      () => loaded.filter((entry) => inDateRange(entry.created_at, from, to)),
      [loaded, from, to],
    );
  const entryLinks = useMemo(
    () =>
      Object.fromEntries(
        (query.data?.pages ?? []).flatMap((page, index) =>
          page.items.map((entry) => {
            const next = new URLSearchParams(searchParams);
            next.set('entry', entry.id);
            const page = query.data?.pageParams[index];
            if (typeof page === 'string') next.set('cursor', page);
            else next.delete('cursor');
            return [entry.id, `/history?${next}`];
          }),
        ),
      ),
    [query.data, searchParams],
  );
  // Agent names for the rows an agent ran; one the caller cannot list
  // still shows as an agent.
  const hasAgent = loaded.some((entry) => entry.agent_id);
  const agents = useResource<Page<Agent>>('/agents?limit=200', hasAgent);
  const agentById = useMemo(
    () => new Map(agents.data?.items.map((agent) => [agent.id, agent]) ?? []),
    [agents.data],
  );
  const exportRows = () =>
    download(
      'query-history.csv',
      historyCsv(items, (id) => agentById.get(id)?.name),
      'text/csv;charset=utf-8',
    );
  const dated = !!from || !!to;
  const filtered =
    cluster !== 'all' ||
    status !== 'all' ||
    actor !== 'all' ||
    kind !== 'all' ||
    !!windowFilter ||
    dated;
  const filterBar = useRef<HTMLDivElement>(null);
  const clearFilters = useClearFilters(
    [
      'cluster_id',
      'status',
      'user_id',
      'kind',
      'from',
      'to',
      'window',
      'cursor',
      'entry',
    ],
    () => filterBar.current?.querySelector<HTMLElement>('button, input'),
    () => setStartCursor(null),
  );
  // Where the linked query is when it is not on screen, in words, and the
  // way out when there is one. Why a query is not among the loaded rows,
  // the page cannot know: it says what may be, and blames the filters
  // only when some are set.
  const narrowed = filtered;
  // The server applies the dates too, so a query outside them is not
  // loaded: when only dates are set, only they are blamed and cleared.
  const datesOnly =
    dated &&
    !windowFilter &&
    [cluster, status, actor, kind].every((value) => value === 'all');
  const hiddenBy = datesOnly ? 'the date range' : 'the filters';
  const CLEAR_FILTERS = datesOnly
    ? { label: 'Clear the dates', keys: ['from', 'to', 'cursor'] }
    : {
        label: 'Clear filters',
        keys: [
          'cluster_id',
          'status',
          'user_id',
          'kind',
          'from',
          'to',
          'window',
          'cursor',
        ],
      };
  const linkedNote: {
    text: string;
    clear?: { label: string; keys: readonly string[] };
  } | null =
    !entry || !query.data || items.some((row) => row.id === entry)
      ? null
      : loaded.some((row) => row.id === entry)
        ? {
            text: 'The linked query is hidden by the date range. Clear the dates to see it.',
            clear: { label: 'Clear the dates', keys: ['from', 'to'] },
          }
        : query.hasNextPage
          ? narrowed
            ? {
                text: `The linked query is not among the loaded rows. It may be older (load more to look for it) or hidden by ${hiddenBy}.`,
                clear: CLEAR_FILTERS,
              }
            : {
                text: 'The linked query is not among the loaded rows. It may be older: load more to look for it.',
              }
          : narrowed
            ? {
                text: `The linked query is not in this list. It may be hidden by ${hiddenBy}, older than the history kept, or belong to someone you cannot see.`,
                clear: CLEAR_FILTERS,
              }
            : {
                text: 'The linked query is not in this list. It may be older than the history kept, or belong to someone you cannot see.',
              };
  // A button that does its work and goes (the note's own, or Try again)
  // must not leave the focus on the page. Once the list is read, the
  // focus moves to the line that then says what is true, unless the
  // linked row has taken it. Try again under the rows (Load more that
  // failed) gives it to the first row it brought, where the screen is:
  // the count is far above, and moving there would leave the new rows.
  const note = useRef<HTMLParagraphElement>(null),
    count = useRef<HTMLParagraphElement>(null);
  const gone = useRef<
    | { button: 'note'; from: string }
    | { button: 'retry' }
    | { button: 'more'; pages: number }
    | null
  >(null);
  useEffect(() => {
    const went = gone.current;
    if (!went || !query.data) return;
    // Not yet: the address has still to change, or the read to end.
    if (went.button === 'note' ? went.from === address : query.isFetching)
      return;
    gone.current = null;
    // The read failed: its panel and Try again are still there, and a
    // later read that works is not this button's doing.
    if (went.button !== 'note' && query.error) return;
    if (document.activeElement !== document.body) return;
    if (went.button !== 'more') {
      (went.button === 'note' ? note : count).current?.focus();
      return;
    }
    const shown = new Set(items.map((row) => row.id));
    const first = query.data.pages
      .slice(went.pages)
      .flatMap((page) => page.items)
      .find((row) => shown.has(row.id));
    const toggle =
      first &&
      document.querySelector<HTMLElement>(
        `tr[data-entry="${CSS.escape(first.id)}"] button[aria-expanded]`,
      );
    (toggle ?? count.current)?.focus({ preventScroll: true });
  });
  // The note's way out keeps the link: the table arrives at the linked
  // row again, opens it, and brings it into view with the focus.
  const [arrivals, setArrivals] = useState(0);
  const clearForLink = (keys: readonly string[]) => {
    const next = new URLSearchParams(searchParams);
    for (const key of keys) next.delete(key);
    setSearchParams(next);
    setArrivals((n) => n + 1);
    gone.current = { button: 'note', from: address };
  };
  const retry = (read: () => Promise<unknown>) => () => {
    gone.current = { button: 'retry' };
    void read();
  };
  const retryMore = () => {
    gone.current = { button: 'more', pages: query.data?.pages.length ?? 0 };
    void query.fetchNextPage();
  };
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Query history</h1>
          <p>
            Query attempts and dry runs, including blocked and cancelled
            queries.
          </p>
        </div>
        <Button disabled={!items.length} onClick={exportRows}>
          Export loaded rows as CSV
        </Button>
      </div>
      <div className="filterbar" ref={filterBar}>
        <Picker
          value={cluster}
          onChange={setCluster}
          label="Cluster"
          options={[
            { value: 'all', label: 'All clusters' },
            ...(clusters.data?.items.map((c) => ({
              value: c.id,
              label: c.name,
            })) ?? []),
          ]}
        />
        <Picker
          value={status}
          onChange={setStatus}
          label="Query status"
          options={[
            { value: 'all', label: 'All statuses' },
            ...[
              'running',
              'unknown',
              'ok',
              'blocked',
              'error',
              'cancelled',
            ].map((value) => ({
              value,
              // The words the Status column uses.
              label: runStatusWords(value as HistoryEntry['status']),
            })),
          ]}
        />
        <Picker
          value={kind}
          onChange={setKind}
          label="Kind of run"
          options={[{ value: 'all', label: 'All kinds' }, ...KINDS]}
        />
        {user?.org_role === 'admin' && (
          <Picker
            value={actor}
            onChange={setActor}
            label="User"
            options={[
              { value: 'all', label: 'All users' },
              ...(users.data?.items.map((u) => ({
                value: u.id,
                label: u.name,
              })) ?? []),
            ]}
          />
        )}
        <DateRange
          onChange={(range) => {
            const next = new URLSearchParams(searchParams);
            for (const key of ['from', 'to'] as const) {
              if (range[key]) next.set(key, range[key]);
              else next.delete(key);
            }
            next.delete('window');
            next.delete('cursor');
            next.delete('entry');
            setStartCursor(null);
            setSearchParams(next, { replace: true });
          }}
          from={from}
          to={to}
          error={rangeError}
        />
        {/* An empty list, or the note about a linked query, has its own. */}
        {filtered && !(query.data && !items.length) && !linkedNote?.clear && (
          <Button onClick={clearFilters}>Clear filters</Button>
        )}
      </div>
      <p className="loaded-note" role="status" tabIndex={-1} ref={count}>
        {windowFilter && 'Last 24 hours · '}
        {(!windowFilter || dated) && `${zoneDates(undefined, noonOf(from))} · `}
        {query.isPending
          ? 'Loading queries…'
          : !query.data
            ? 'Count unavailable.'
            : `${matchingOf(items.length, loaded.length, 'loaded query', 'loaded queries')}.${query.hasNextPage ? ' Load more to include older rows.' : ''}`}
      </p>
      {linkedNote && (
        <div className="callout warning linked-note">
          <p role="status" tabIndex={-1} ref={note}>
            {linkedNote.text}
          </p>
          {linkedNote.clear && (
            <Button onClick={() => clearForLink(linkedNote.clear!.keys)}>
              {linkedNote.clear.label}
            </Button>
          )}
        </div>
      )}
      {query.isPending ? (
        <Skeleton />
      ) : query.error && !query.data ? (
        <ErrorPanel error={query.error} retry={retry(() => query.refetch())} />
      ) : (
        <>
          {/* A failed refresh keeps the rows on screen, with the error
              above them; a retry does not rebuild the table. */}
          {query.isRefetchError && (
            <ErrorPanel
              error={query.error}
              retry={retry(() => query.refetch())}
            />
          )}
          <HistoryTable
            key={arrivals}
            clusters={clusters.data?.items ?? []}
            items={items}
            initialExpanded={entry}
            entryLinks={entryLinks}
            showUser={user?.org_role === 'admin'}
            agents={agentById}
            settled={!hasAgent || !agents.isPending}
            filtered={filtered}
            more={query.hasNextPage}
            onClearFilters={clearFilters}
          />
        </>
      )}
      {query.isFetchNextPageError && (
        <ErrorPanel error={query.error} retry={retryMore} />
      )}
      {query.hasNextPage && !query.isFetchNextPageError && (
        // Not disabled while it loads: the focus stays on it.
        <Button
          aria-disabled={query.isFetchingNextPage || undefined}
          onClick={() => {
            if (query.isFetchingNextPage) return;
            gone.current = {
              button: 'more',
              pages: query.data?.pages.length ?? 0,
            };
            void query.fetchNextPage();
          }}
        >
          {query.isFetchingNextPage ? 'Loading…' : 'Load more queries'}
        </Button>
      )}
    </>
  );
}
