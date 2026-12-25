import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { AlertTriangle, Clock, Lock } from 'lucide-react';
import type {
  Agent,
  Page,
  AuditEvent,
  AuditIntegrity,
  AuditVerification,
  User,
  Cluster,
} from '../../api/types';
import { params, request } from '../../api/client';
import { useAction, useResource } from '../../lib/query';
import {
  Button,
  Empty,
  ErrorPanel,
  Picker,
  Skeleton,
  EnvBadge,
  Badge,
  FormError,
} from '../../components/ui';
import {
  DateRange,
  inDateRange,
  readDateRange,
  serverDateRange,
  startReached,
} from '../../components/ui/date-range';
import { DateTime, RelativeTime, useToday } from '../../components/ui/time';
import { csvCell, download, matchingOf, message } from '../../lib/utils';
import { dayKey, dayLabel, noonOf, zoneDates } from '../../lib/time';
import {
  actionNames,
  actionScope,
  auditActionFilter,
  auditTarget,
  recordedEmails,
  type TargetNames,
  auditSummary,
  integrityView,
  problemPlace,
  verificationText,
  verifyRefusal,
} from '../../lib/audit';
import { ActionFilter } from './audit-action-filter';
import { useClearFilters } from '../../lib/filters';
export function AuditPage() {
  // Day headings follow the clock past midnight.
  const today = useToday();
  const [searchParams, setSearchParams] = useSearchParams();
  const actionFilter = useMemo(
    () =>
      auditActionFilter({
        exact: searchParams.get('action'),
        start: searchParams.get('action_start'),
      }),
    [searchParams],
  );
  const action = actionFilter.text,
    actor = searchParams.get('actor_id') ?? 'all',
    // The dates the address asks for, when they are a range at all.
    { from, to, error: rangeError } = readDateRange(searchParams);
  const filtered = !!(from || to || action || actor !== 'all');
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === 'all' || !value) next.delete(key);
    else next.set(key, value);
    next.delete('cursor');
    next.delete('event');
    setSearchParams(next, { replace: true });
  };
  const setActor = (value: string) => update('actor_id', value);
  // A name chosen from the list is filtered by the server; typed text
  // matches the start of the name in loaded events once typing pauses.
  const [actionInput, setActionInput] = useState(action);
  // What this field put in the address and has not seen come back yet.
  const wrote = useRef<string[]>([]);
  const setAction = (key: 'action' | 'action_start', value: string) => {
    const text = value.trim();
    if (text !== action) wrote.current.push(text);
    const next = new URLSearchParams(searchParams);
    next.delete('action');
    next.delete('action_start');
    if (text) next.set(key, text);
    next.delete('cursor');
    next.delete('event');
    setSearchParams(next, { replace: true });
  };
  const setActionRef = useRef(setAction);
  setActionRef.current = setAction;
  // The address is put into the field only when something else changed it
  // (a link, Back, Clear filters). The field's own text coming back is
  // older than the field: echoing it would undo the keys pressed since,
  // and a space typed last.
  useEffect(() => {
    const own = wrote.current.lastIndexOf(action);
    wrote.current = own < 0 ? [] : wrote.current.slice(own + 1);
    if (own < 0) setActionInput(action);
  }, [action]);
  useEffect(() => {
    if (actionInput.trim() === action) return;
    const timer = setTimeout(
      () => setActionRef.current('action_start', actionInput),
      300,
    );
    return () => clearTimeout(timer);
  }, [actionInput, action]);
  const filterBar = useRef<HTMLDivElement>(null);
  const clearFilters = useClearFilters(
    ['action', 'action_start', 'actor_id', 'from', 'to', 'cursor', 'event'],
    () => filterBar.current?.querySelector<HTMLElement>('input, button'),
  );
  const users = useResource<{ items: User[] }>('/users');
  const clusters = useResource<{ items: Cluster[] }>('/clusters');
  const sentinel = useRef<HTMLDivElement>(null);
  const serverAction = actionFilter.server;
  const range = serverDateRange(from, to);
  const query = useInfiniteQuery({
    queryKey: [
      'api',
      'audit',
      serverAction,
      actor,
      range,
      searchParams.get('cursor'),
    ],
    queryFn: ({ pageParam, signal }) =>
      request<{ items: AuditEvent[]; next_cursor: string | null }>(
        `/audit${params({ ...range, action: serverAction, actor_id: actor === 'all' ? undefined : actor, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: searchParams.get('cursor') as string | null,
    // Older pages than the range's first day hold nothing to show.
    getNextPageParam: (page) =>
      startReached(page.items, from)
        ? undefined
        : (page.next_cursor ?? undefined),
  });
  const {
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = query;
  // While loaded events are filtered here (an action's start, a date
  // range), more pages are loaded on request only: few matches would keep
  // the end of the list in view and load the whole log.
  const filteredHere = actionFilter.prefix || !!from || !!to;
  // Read when the observer answers: the list can shrink into view before
  // the effect below has stopped watching.
  const filteredRef = useRef(filteredHere);
  filteredRef.current = filteredHere;
  useEffect(() => {
    const element = sentinel.current;
    if (!element || filteredHere) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          entries.some((entry) => entry.isIntersecting) &&
          !filteredRef.current &&
          hasNextPage &&
          !isFetchingNextPage &&
          !isFetchNextPageError
        )
          void fetchNextPage();
      },
      { rootMargin: '150px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
    filteredHere,
  ]);
  const loaded = useMemo(
      () => query.data?.pages.flatMap((page) => page.items) ?? [],
      [query.data],
    ),
    items = useMemo(
      () =>
        loaded.filter(
          (event) =>
            actionFilter.matches(event.action) &&
            inDateRange(event.created_at, from, to),
        ),
      [loaded, from, to, actionFilter],
    );
  const actionChoices = useMemo(
    () => actionNames(loaded.map((event) => event.action)),
    [loaded],
  );
  const eventLinks = useMemo(
    () =>
      Object.fromEntries(
        (query.data?.pages ?? []).flatMap((page, index) =>
          page.items.map((event) => {
            const next = new URLSearchParams(searchParams);
            next.set('event', event.id);
            const cursor = query.data?.pageParams[index];
            if (typeof cursor === 'string') next.set('cursor', cursor);
            else next.delete('cursor');
            return [event.id, `/audit?${next}`];
          }),
        ),
      ),
    [query.data, searchParams],
  );
  const clusterById = useMemo(
    () => new Map(clusters.data?.items.map((c) => [c.id, c])),
    [clusters.data],
  );
  const agents = useResource<Page<Agent>>(
    '/agents?limit=200',
    loaded.some((event) => event.target_type === 'agent'),
  );
  // Names of the things events point at, by type and id.
  const names = useMemo(
    () => ({
      cluster: new Map(clusters.data?.items.map((c) => [c.id, c.name])),
      user: new Map(users.data?.items.map((u) => [u.id, u.email])),
      agent: new Map(agents.data?.items.map((a) => [a.id, a.name])),
      recordedUser: recordedEmails(loaded),
    }),
    [clusters.data, users.data, agents.data, loaded],
  );
  const exportRows = () =>
    download(
      'audit-log.csv',
      [
        [
          'id',
          'action',
          'actor',
          'target_type',
          'target_id',
          'ip',
          'details',
          'created_at',
          'seq',
          'sealed',
        ]
          .map(csvCell)
          .join(','),
        ...items.map((event) =>
          [
            event.id,
            event.action,
            event.actor?.email,
            event.target_type,
            event.target_id,
            event.ip,
            JSON.stringify(event.details),
            event.created_at,
            event.seq,
            event.sealed,
          ]
            .map(csvCell)
            .join(','),
        ),
      ].join('\r\n'),
      'text/csv;charset=utf-8',
    );
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Audit log</h1>
          <p>
            An append-only record of query and administration activity, sealed
            into a hash chain so that a change made outside the gateway shows.
          </p>
        </div>
        <Button disabled={!items.length} onClick={exportRows}>
          Export loaded rows as CSV
        </Button>
      </div>
      <Integrity />
      <div className="filterbar" ref={filterBar}>
        <ActionFilter
          value={actionInput}
          names={actionChoices}
          onType={setActionInput}
          onPick={(name) => {
            setActionInput(name);
            setAction('action', name);
          }}
          // Spaces around the text are not part of the filter: once the
          // field is left, it shows what is filtered.
          onLeave={() => setActionInput((text) => text.trim())}
          describedBy="audit-action-help"
        />
        <Picker
          value={actor}
          onChange={setActor}
          label="Audit actor"
          options={[
            { value: 'all', label: 'All actors' },
            ...(users.data?.items.map((u) => ({
              value: u.id,
              label: u.name,
            })) ?? []),
          ]}
        />
        <DateRange
          onChange={(range) => {
            const next = new URLSearchParams(searchParams);
            for (const key of ['from', 'to'] as const) {
              if (range[key]) next.set(key, range[key]);
              else next.delete(key);
            }
            next.delete('cursor');
            next.delete('event');
            setSearchParams(next, { replace: true });
          }}
          from={from}
          to={to}
          error={rangeError}
        />
        {/* An empty list has its own. */}
        {filtered && !(query.data && !items.length) && (
          <Button onClick={clearFilters}>Clear filters</Button>
        )}
      </div>
      <p className="loaded-note" role="status">
        {zoneDates(undefined, noonOf(from))} ·{' '}
        {query.isPending
          ? 'Loading events…'
          : !query.data
            ? 'Count unavailable.'
            : `${matchingOf(items.length, loaded.length, 'loaded event')}. Export includes these rows only.`}
        <span id="audit-action-help">
          {actionScope(actionFilter, {
            loaded: !!query.data,
            more: query.hasNextPage,
            linked: !!searchParams.get('cursor'),
            dated: !!from || !!to,
            actor:
              actor === 'all'
                ? null
                : (users.data?.items.find((user) => user.id === actor)?.name ??
                  'the chosen actor'),
          })}
        </span>
      </p>
      {query.isPending ? (
        <Skeleton />
      ) : query.error && !query.isFetchNextPageError ? (
        <ErrorPanel error={query.error} retry={() => void query.refetch()} />
      ) : items.length === 0 && filtered ? (
        <Empty
          title={
            query.hasNextPage
              ? 'No matches in the loaded events yet'
              : 'No audit events match these filters'
          }
          // Typed text looks only in the loaded events, and the server's
          // days are UTC days: a page can hold no match with more to come.
          description={
            query.hasNextPage
              ? 'Load more to look in older events, or clear the filters.'
              : 'Clear the filters to see more activity.'
          }
          action={<Button onClick={clearFilters}>Clear filters</Button>}
        />
      ) : items.length === 0 ? (
        <Empty
          title="No audit events yet"
          description="Sign-ins, queries and changes to the workspace are recorded here."
        />
      ) : (
        <div className="table-wrap">
          {/* Up to 900 px each row is a card: its cells name themselves. */}
          <table className="audit-table phone-cards" aria-label="Audit events">
            <thead>
              <tr>
                <th scope="col">Action</th>
                <th scope="col">Actor</th>
                <th scope="col">Target</th>
                <th scope="col">IP address</th>
                <th scope="col">Time</th>
                <th scope="col">Sealed</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {items.map((event, index) => {
                const target = event.target_id
                  ? clusterById.get(event.target_id)
                  : undefined;
                return (
                  <Fragment key={event.id}>
                    {(index === 0 ||
                      dayKey(items[index - 1]!.created_at) !==
                        dayKey(event.created_at)) && (
                      <tr className="day-heading">
                        <th colSpan={7} scope="colgroup">
                          {dayLabel(event.created_at, today)}
                        </th>
                      </tr>
                    )}
                    <tr>
                      <td>
                        <AuditStatement event={event} />
                      </td>
                      <td data-label="Actor">
                        {event.actor?.email ?? 'System'}
                      </td>
                      <td data-label="Target">
                        <AuditTarget event={event} names={names} />
                        {target && (
                          <small>
                            <EnvBadge environment={target.environment} />
                          </small>
                        )}
                      </td>
                      <td data-label="IP address" className="mono muted">
                        {event.ip ?? '—'}
                      </td>
                      <td data-label="Time" className="nowrap">
                        <RelativeTime value={event.created_at} />
                      </td>
                      <td data-label="Sealed" className="nowrap">
                        <SealMark sealed={event.sealed} />
                      </td>
                      <td data-label="Details">
                        <details
                          className="audit-details"
                          open={searchParams.get('event') === event.id}
                        >
                          <summary>JSON details</summary>
                          <Link to={eventLinks[event.id] ?? '/audit'}>
                            Link to event
                          </Link>
                          <pre className="json-preview" tabIndex={0}>
                            {JSON.stringify(event.details, null, 2)}
                          </pre>
                        </details>
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {query.isFetchNextPageError && (
        <ErrorPanel
          error={query.error}
          retry={() => void query.fetchNextPage()}
        />
      )}
      <div ref={sentinel}>
        {query.hasNextPage && !query.isFetchNextPageError && (
          <Button
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? 'Loading…' : 'Load more events'}
          </Button>
        )}
      </div>
    </>
  );
}

/** What an event acted on: its name, linked where it has a page, or its
 * kind and a short id; the full id on hover and in the export. */
function AuditTarget({
  event,
  names,
}: {
  event: AuditEvent;
  names: TargetNames;
}) {
  const target = auditTarget(event, names);
  return target.href ? (
    <Link to={target.href} title={target.title}>
      {target.label}
    </Link>
  ) : (
    <span title={target.title}>{target.label}</span>
  );
}

/** Whether an event is in the hash chain, in words and a shape. */
function SealMark({ sealed }: { sealed: boolean }) {
  return sealed ? (
    <span
      className="seal-mark"
      title="In the hash chain: a later change to this event would show."
    >
      <Lock size={14} aria-hidden="true" />
      Sealed
    </span>
  ) : (
    <span
      className="seal-mark waiting"
      title="Not in the hash chain yet. Events are sealed a few seconds after they are written."
    >
      <Clock size={14} aria-hidden="true" />
      Waiting
    </span>
  );
}

/** The state of the hash chain, and a check on demand with its answer in
 * place. The state is read again every fifteen seconds. */
function Integrity() {
  // Never from the cache: opening the screen shows the state as it is now.
  const integrity = useQuery({
    queryKey: ['api', '/audit/integrity'],
    queryFn: ({ signal }) =>
      request<AuditIntegrity>('/audit/integrity', { signal }),
    staleTime: 0,
    refetchInterval: 15000,
  });
  // The answer and a refusal both stay under the button, not in a toast.
  const verify = useAction<AuditVerification>('', { quietErrors: true });
  const [result, setResult] = useState<AuditVerification | null>(null),
    [refused, setRefused] = useState<string | null>(null);
  const view = integrity.data ? integrityView(integrity.data) : null;
  const checkedAt = integrity.data?.verification.checked_at ?? null;
  const said = result ? verificationText(result) : null;
  return (
    <section className="audit-integrity" aria-label="Audit log integrity">
      {integrity.isPending ? (
        <p className="muted" role="status">
          Reading the state of the hash chain…
        </p>
      ) : integrity.error || !view ? (
        <FormError>
          The state of the hash chain could not be read.{' '}
          {message(integrity.error)}
        </FormError>
      ) : view.problem ? (
        <div className="callout danger integrity-broken" role="alert">
          <AlertTriangle size={18} aria-hidden="true" />
          <div>
            <p>
              <Badge variant="verdict" tone="danger">
                Chain broken
              </Badge>{' '}
              <strong>{view.headline}</strong>
            </p>
            <p>
              <strong>{view.problem.title}.</strong> {view.problem.meaning}
            </p>
            <p>
              {problemPlace(view.problem)}
              {view.problem.audit_id && (
                <>
                  {' '}
                  Event <span className="mono">{view.problem.audit_id}</span>.
                </>
              )}{' '}
              Events before that position still match the chain; treat that
              event and the ones after it as unproven. Keep the database as it
              is, and run <span className="mono">verify-audit</span> against a
              checkpoint from the gateway&apos;s logs.
            </p>
            <p className="muted">{view.counts}</p>
          </div>
        </div>
      ) : (
        <>
          <p className="integrity-line" role="status">
            {view.state === 'partial' && (
              <Badge variant="verdict" tone="warning">
                Partly verified
              </Badge>
            )}
            {view.headline}
            {checkedAt && view.state !== 'pending' && (
              <>
                {' '}
                <DateTime value={checkedAt} />
              </>
            )}
            {' · '}
            {view.counts}
          </p>
          {view.notes.map((note) => (
            <p className="integrity-note" key={note}>
              {note}
            </p>
          ))}
        </>
      )}
      <div className="audit-verify">
        <Button
          size="small"
          disabled={verify.isPending}
          onClick={() => {
            setResult(null);
            setRefused(null);
            verify.mutate(
              { path: '/audit/verify', body: {} },
              {
                onSuccess: (outcome) => setResult(outcome),
                onError: (error) => setRefused(verifyRefusal(error)),
              },
            );
          }}
        >
          {verify.isPending ? 'Verifying…' : 'Verify now'}
        </Button>
        <p
          className={refused || said?.bad ? 'error-text' : 'muted'}
          role="status"
        >
          {refused ?? said?.text ?? ''}
        </p>
      </div>
    </section>
  );
}

function AuditStatement({ event }: { event: AuditEvent }) {
  const summary = auditSummary(event);
  return (
    <>
      {event.action.replaceAll('.', ' · ')}
      {summary && (
        <div className="audit-summary">
          {summary.blocked && (
            <Badge variant="verdict" tone="danger">
              Blocked
            </Badge>
          )}
          <span className="muted">{summary.text}</span>
        </div>
      )}
    </>
  );
}
