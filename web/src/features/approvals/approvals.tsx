import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Inbox, Link2, MessageSquarePlus, X } from 'lucide-react';
import {
<<<<<<< ours
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Approval, Cluster, Page } from '../../api/types';
||||||| base
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { Approval, Cluster, Page } from '../../api/types';
=======
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { Approval, Cluster, ApprovalPage } from '../../api/types';
>>>>>>> theirs
import { params, request } from '../../api/client';
import { useAction, useResource } from '../../lib/query';
import {
  ActorBadge,
  Button,
  Confirm,
  Empty,
  EnvBadge,
  ErrorPanel,
  Field,
  FormError,
  Picker,
  RiskMeter,
  Skeleton,
  SteadyLabel,
  TabBar,
  keepFocus,
} from '../../components/ui';
import { useUser } from '../auth/session';
import { CommandLine } from '../../components/ui/command-line';
import { DEMO_AGENT, DEMO_GUIDE } from '../../lib/demo';
import {
  DateTime,
  ExpiryTime,
  RelativeTime,
  useNow,
} from '../../components/ui/time';
import { message } from '../../lib/utils';
import { useMedia, useWidth } from '../../lib/media';
import { RequestState } from './request-state';
import {
  awaitsAction,
  inView,
  viewOf,
  matchesSearch,
  boundText,
  endedAt,
  expiryNews,
  isEffectChanged,
  needsPreview,
  whatHappened,
} from '../../lib/approval-presentation';
import { ChangesSection, usePreview } from './preview';
import { ReceiptSection } from './receipt';
import { ApprovalResult } from './result';
import { ChecksSection, StatementSection } from './statement';
import { nextStep, timelineOf, type Step } from './decision';
import { useRemembered, useRequestList } from './request-list';
import { useAddressText, useClearFilters } from '../../lib/filters';
import { isMissing } from '../../lib/missing';
import { usePageTitle } from '../../lib/page-title';

/** Two panes need this much room on the page (not in the window: the
 * sidebar may be wide or a rail): below it the list would cut who asked and
 * where, so the list and the request are two views. Until the page is
 * measured, the window decides. */
const TWO_PANES = 1100;
const NARROW = '(max-width: 1279px)';
/** Kept with the history step that opens a request from the list: the
 * step before it is then known to be the list. */
const FROM_LIST = { fromList: true };
const openedFromList = (state: unknown) =>
  !!state && typeof state === 'object' && 'fromList' in state;
/** Short or narrow screens: the header scrolls away under a one-line
 * status, and the decision bar is one row with the note behind a button. */
const COMPACT_DECISION = '(max-width: 760px), (max-height: 760px)';

const TABS = ['pending', 'approved', 'done', 'mine', 'all'] as const;
const EMPTY_TITLE: Record<string, string> = {
  pending: 'Nothing waiting for review',
  approved: 'Nothing approved and waiting to run',
  done: 'No finished requests yet',
  mine: 'You have not asked for a write yet',
};
const EMPTY_DESCRIPTION: Record<string, string> = {
  approved: 'An approved write waits here until someone runs it.',
  done: 'Requests that ran, failed, or were rejected, withdrawn or expired are kept here.',
  mine: 'A write you ask for in the console waits here for a second person.',
};
const tabLabel = (tab: string) => tab.charAt(0).toUpperCase() + tab.slice(1);

/** No request at all, and no filter: what lands here, and how to see one
 * arrive. It replaces the views, which would all be empty. */
function FirstRequest() {
  return (
    <div className="ar-first-wrap">
      <section className="ar-first" aria-labelledby="ar-first-title">
        <Inbox size={20} strokeWidth={1.5} aria-hidden />
        <h2 id="ar-first-title">No requests yet</h2>
        <p>
          Writes that the policy holds wait here for a second person, whether
          someone asked for them in the console or an agent did. Each shows what
          it would change before anyone approves it; on PostgreSQL, the exact
          rows.
        </p>
        <p>To watch one arrive, start the demo and run its agent:</p>
        <CommandLine
          command={DEMO_AGENT}
          label="the command that runs the demo agent"
        />
        <div className="ar-first-actions">
          <Link className="button secondary" to="/console">
            Open console
          </Link>
          <Link to={DEMO_GUIDE}>Read the demo guide</Link>
        </div>
      </section>
    </div>
  );
}

export function ApprovalsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [notes, setNotes] = useState<Record<string, string>>({});
<<<<<<< ours
  const page = useRef<HTMLDivElement>(null);
  const pageWidth = useWidth(page),
    narrowWindow = useMedia(NARROW),
    narrow = pageWidth === null ? narrowWindow : pageWidth < TWO_PANES,
    user = useUser(),
    navigate = useNavigate(),
    location = useLocation();
  const selected = searchParams.get('id');
  // A link that names a request but no view (the Permalink) opens the view
  // that holds it, so its row shows and is selected.
  const linked = useQuery({
    queryKey: ['api', `/approvals/${selected}`],
    queryFn: ({ signal }) =>
      request<Approval>(`/approvals/${selected}`, { signal }),
    enabled: !!selected && !searchParams.has('tab'),
  });
  const tab = searchParams.get('tab') ?? 'pending';
  // Chosen once, on arrival: the view then stays put while the request
  // changes (a reject does not carry the screen off to Done).
  const arrivedIn =
    !searchParams.has('tab') && linked.data ? viewOf(linked.data.status) : null;
  useEffect(() => {
    if (!arrivedIn) return;
    const next = new URLSearchParams(searchParams);
    next.set('tab', arrivedIn);
    setSearchParams(next, { replace: true, state: location.state });
  }, [arrivedIn, searchParams, setSearchParams, location.state]);
||||||| base
  // Below this width the list and the request are two views, not two panes.
  const narrow = useMedia('(max-width: 1023px)'),
    user = useUser();
  const counts = useResource<Page<Approval>>('/approvals?limit=50');
  const tab = searchParams.get('tab') ?? 'pending',
    selected = searchParams.get('id');
=======
  // Below this width the list and the request are two views, not two panes.
  const narrow = useMedia('(max-width: 1023px)');
  const tab = TABS.find((t) => t === searchParams.get('tab')) ?? 'pending',
    selected = searchParams.get('id');
>>>>>>> theirs
  const clusterFilter = searchParams.get('cluster_id') ?? 'all',
<<<<<<< ours
    typed = searchParams.get('q') ?? '',
    // Spaces alone are not a search, and spaces around one are not part
    // of it.
    search = typed.trim();
  const update = (
    key: string,
    value: string | null,
    { push = false }: { push?: boolean } = {},
  ) => {
||||||| base
    search = searchParams.get('q') ?? '';
  const update = (key: string, value: string | null) => {
=======
    search = searchParams.get('q') ?? '';
  const reviewable =
    tab === 'pending' && searchParams.get('reviewable') === 'true';
  const filtered = !!search || clusterFilter !== 'all' || reviewable;
  const update = (key: string, value: string | null) => {
>>>>>>> theirs
    const next = new URLSearchParams(searchParams);
<<<<<<< ours
    // "all" is a picker's "no filter"; typed in the search it is a search.
    if (!value || (value === 'all' && key !== 'tab' && key !== 'q'))
      next.delete(key);
||||||| base
    if (!value || (value === 'all' && key !== 'tab')) next.delete(key);
=======
    if (!value || (value === 'all' && key === 'cluster_id')) next.delete(key);
>>>>>>> theirs
    else next.set(key, value);
<<<<<<< ours
    // The step that opens a request from the list says so, and keeps
    // saying so while that step is rewritten in place.
    setSearchParams(next, {
      replace: !push,
      state: push ? FROM_LIST : location.state,
    });
||||||| base
    setSearchParams(next, { replace: true });
=======
    if (key === 'tab') next.delete('reviewable');
    setSearchParams(next, { replace: true });
>>>>>>> theirs
  };
  // Opening a request as its own view is a step Back undoes; in two panes
  // a row is only a selection beside the list, and Back leaves the page.
  const setTab = (value: string) => update('tab', value),
    setSelected = (value: string | null) =>
      update('id', value, { push: !!value && narrow });
  const clusters = useResource<{ items: Cluster[] }>('/clusters');
<<<<<<< ours
  const clusterId = clusterFilter === 'all' ? undefined : clusterFilter;
  // The newest fifty of every view, of the chosen cluster, read again as
  // the lists are: a decision made elsewhere moves the counts too.
  const counts = useResource<Page<Approval>>(
    `/approvals${params({ cluster_id: clusterId, limit: 50 })}`,
    true,
    5000,
  );
  // The open request as last read: a decision made here counts at once,
  // also for a request older than the newest fifty.
  const opened = useQuery({
    queryKey: ['api', `/approvals/${selected}`],
    queryFn: ({ signal }) =>
      request<Approval>(`/approvals/${selected}`, { signal }),
    enabled: false,
  }).data;
  const query = useRequestList(tab, clusterId);
  const loaded = useMemo(() => query.data ?? [], [query.data]);
  const inTab = useMemo(
    () => loaded.filter((item) => inView(tab, item, user?.id)),
    [loaded, tab, user?.id],
  );
  const items = useMemo(
    () => inTab.filter((item) => matchesSearch(item, search)),
    [inTab, search],
  );
  const filtered = !!search || clusterFilter !== 'all';
  // Nothing to list in any view: one card says what comes here. A filter,
  // or a request named in the address, keeps the views.
  const noneAtAll =
    !filtered &&
    !selected &&
    !!counts.data &&
    counts.data.items.length === 0 &&
    !counts.data.next_cursor;
  // What is read now: the newest fifty of every view, and this view as far
  // as it is loaded.
  const fresh = useMemo(() => {
    const byId = new Map<string, Approval>();
    for (const item of [...(counts.data?.items ?? []), ...loaded])
      byId.set(item.id, item);
    if (opened && opened.id === selected) byId.set(opened.id, opened);
    return [...byId.values()];
  }, [counts.data, loaded, opened, selected]);
  const known = useRemembered(fresh);
  // With a cluster chosen, the counts and the matches are that cluster's.
  const inCluster = (item: Approval) =>
    !clusterId || item.cluster_id === clusterId;
  // The count of a view is exact when all of its requests are read now:
  // there are no more than the newest fifty, or this view is read to its
  // end and is that view, or reads every status (Done, All). Otherwise it
  // counts what has been read since the page opened, and says "+".
  const allRead = !!counts.data && !counts.data.next_cursor;
  const viewRead = !!query.data && !query.hasNextPage;
  const countOf = (view: string) => {
    const here = viewRead && (view === tab || tab === 'done' || tab === 'all');
    const read = here ? loaded : allRead ? fresh : [...known.values()];
    return {
      count: read.filter(
        (item) => inCluster(item) && inView(view, item, user?.id),
      ).length,
      exact: here || allRead,
    };
||||||| base
  const filter = {
    cluster_id: clusterFilter === 'all' ? undefined : clusterFilter,
    status: tab === 'pending' || tab === 'approved' ? tab : undefined,
    mine: tab === 'mine' ? 'true' : undefined,
=======
  const filter = {
    q: search || undefined,
    reviewable: reviewable ? 'true' : undefined,
    cluster_id: clusterFilter === 'all' ? undefined : clusterFilter,
    status: tab === 'pending' || tab === 'approved' ? tab : undefined,
    mine: tab === 'mine' ? 'true' : undefined,
>>>>>>> theirs
  };
<<<<<<< ours
  // A search with no match here may match in another view. Only requests
  // that All shows as it opens are counted, so "Show them in All" does.
  const elsewhere = search
    ? fresh.filter(
        (item) =>
          inCluster(item) &&
          !inView(tab, item, user?.id) &&
          matchesSearch(item, search),
      ).length
    : 0;
  const showInAll = elsewhere > 0 && (
    <Button
      onClick={(event) => {
        // The button goes with the empty state: the focus stays in the pane.
        keepFocus(event.currentTarget);
        setTab('all');
      }}
    >
      Show {elsewhere === 1 ? 'it' : 'them'} in All
    </Button>
  );
  const searchField = useRef<HTMLInputElement>(null);
  const searchText = useAddressText(typed, (text) => update('q', text));
  const clearFilters = useClearFilters(
    ['q', 'cluster_id'],
    () => searchField.current,
||||||| base
  const query = useInfiniteQuery({
    queryKey: ['api', 'approvals', filter],
    queryFn: ({ pageParam, signal }) =>
      request<Page<Approval>>(
        `/approvals${params({ ...filter, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    refetchInterval: 5000,
  });
  const loaded = useMemo(
    () => query.data?.pages.flatMap((page) => page.items) ?? [],
    [query.data],
=======
  const query = useInfiniteQuery({
    queryKey: ['api', 'approvals', filter],
    queryFn: ({ pageParam, signal }) =>
      request<ApprovalPage>(
        `/approvals${params({ ...filter, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    refetchInterval: 5000,
  });
  const items = useMemo(
    () => query.data?.pages.flatMap((page) => page.items) ?? [],
    [query.data],
>>>>>>> theirs
  );
<<<<<<< ours
||||||| base
  const items = useMemo(() => {
    const needle = search.toLowerCase();
    return loaded.filter((item) =>
      `${item.reason} ${item.sql} ${item.requester.name} ${item.agent?.name ?? ''}`
        .toLowerCase()
        .includes(needle),
    );
  }, [loaded, search]);
=======
  const counts = query.data?.pages[0]?.counts;
  const countFor = (value: (typeof TABS)[number]) =>
    counts?.[reviewable && value === 'pending' ? 'reviewable' : value];
  const total = countFor(tab);
  const clear = () => setSearchParams({ tab }, { replace: true });
>>>>>>> theirs
  const clusterById = useMemo(
    () => new Map(clusters.data?.items.map((c) => [c.id, c]) ?? []),
    [clusters.data],
  );
  const view = narrow ? (selected ? 'detail' : 'list') : 'split';
  // Back to the list, or the request closed: focus the request just left
  // once the list shows again, or the list when that row is gone (it moved
  // to another tab). Focus never falls to the page.
  const returnTo = useRef<string | null>(null);
  const listPane = useRef<HTMLDivElement>(null);
  // The request a step back is already closing: the address says so only
  // once the browser has gone back, and a second close before then would
  // go back again, off the page.
  const closing = useRef<string | null>(null);
  useEffect(() => {
    closing.current = null;
  }, [selected]);
  const back = () => {
    if (closing.current !== null && closing.current === selected) return;
    returnTo.current = selected;
    // Opened from this list: go back the step that opened it, so Back in
    // the browser does not open it again. Only that step knows the list
    // is the one before it: a request reached another way (a link, the
    // Permalink) is closed in place.
    if (openedFromList(location.state) && view === 'detail') {
      closing.current = selected;
      navigate(-1);
    } else setSelected(null);
  };
  // On a narrow screen the request is a sheet over the list: Escape closes
  // it, as it closes the other sheets, unless a dialog or menu is open.
  const backRef = useRef(back);
  useEffect(() => {
    backRef.current = back;
  });
  useEffect(() => {
    if (view !== 'detail') return;
    const listener = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="menu"], [role="listbox"]',
        )
      )
        return;
      event.preventDefault();
      // In a field (the review note), Escape first leaves the field.
      const field =
        event.target instanceof HTMLElement &&
        event.target.closest('input, textarea, [contenteditable="true"]');
      if (field) {
        document.querySelector<HTMLElement>('.ar-title')?.focus();
        return;
      }
      backRef.current();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [view]);
  // Back in the browser from a request opened here: the row it came from.
  const shown = useRef(selected);
  useEffect(() => {
    if (shown.current && !selected && !returnTo.current)
      returnTo.current = shown.current;
    shown.current = selected;
  }, [selected]);
  useEffect(() => {
    if (selected || !returnTo.current) return;
    const id = returnTo.current;
    returnTo.current = null;
    // The route change may finish after the user has opened another control.
    // Moving focus out of an open menu would dismiss it.
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest('.ar-page'))
      return;
    const row = document.getElementById(`row-${id}`);
    const list = listPane.current?.querySelector<HTMLElement>('.ar-list');
    (row ?? list ?? listPane.current)?.focus();
  }, [selected, view]);
  return (
    <div className="ar-page" data-view={view} ref={page}>
      <div className="ar-head">
        <div className="ar-title-block">
          <h1>Approvals</h1>
          <p>
            Writes wait here until a second person approves them. You cannot
            approve your own.
          </p>
        </div>
        <div className="ar-filters">
          <input
<<<<<<< ours
            ref={searchField}
            aria-label="Search loaded approvals"
||||||| base
            aria-label="Search loaded approvals"
=======
            aria-label="Search approvals"
>>>>>>> theirs
            placeholder="Search requests"
            type="search"
            {...searchText}
          />
          <Picker
            label="Approval cluster"
            value={clusterFilter}
            onChange={(value) => update('cluster_id', value)}
            options={[
              { value: 'all', label: 'All clusters' },
              ...(clusters.data?.items.map((cluster) => ({
                value: cluster.id,
                label: cluster.name,
              })) ?? []),
            ]}
          />
        </div>
      </div>
<<<<<<< ours
      {noneAtAll ? (
        <FirstRequest />
      ) : (
        <TabBar
          className="ar-tabs"
          value={tab}
          onChange={setTab}
          items={TABS.map((value) => {
            const { count, exact } = countOf(value);
            return {
              value,
              label: (
                <span>
                  {/* Words and count each keep room for their bold. With
                    more requests than the newest fifty, any view's count
                    may read "N+" until its view is read to its end, as a
                    chosen view is: then it keeps room for the "+" it may
                    lose, so choosing moves no tab. With all read, every
                    count is exact and keeps none. */}
                  <SteadyLabel>{tabLabel(value)}</SteadyLabel>{' '}
                  <span className="muted">
                    <SteadyLabel
                      room={counts.data?.next_cursor ? `${count}+` : undefined}
                    >
                      {`${counts.data || exact ? count : '—'}${counts.data && !exact ? '+' : ''}`}
                    </SteadyLabel>
                  </span>
                </span>
              ),
            };
          })}
        >
          <div className="ar-split">
            <div
              className="ar-list-pane"
              ref={listPane}
              tabIndex={-1}
              data-focus-return
            >
              <p className="ar-count" role="status">
                {query.isPending
                  ? 'Loading requests…'
                  : !query.data
                    ? 'Requests are unavailable.'
                    : `${
                        search
                          ? `${items.length} of ${inTab.length} ${items.length === 1 ? 'matches' : 'match'} “${search}”`
                          : `${inTab.length} ${inTab.length === 1 ? 'request' : 'requests'}`
                      }${query.hasNextPage ? ` in the ${loaded.length} loaded` : ''}`}
              </p>
              {query.isPending ? (
                <Skeleton />
              ) : query.error ? (
                <ErrorPanel
                  error={query.error}
                  retry={() => {
                    void query.refetch();
                    if (counts.isError) void counts.refetch();
                  }}
                />
              ) : items.length === 0 && query.hasNextPage ? (
                // More can load: that comes first, whatever else is known.
                <Empty
                  title={`None in the ${loaded.length} loaded${search ? ` match “${search}”` : ''}`}
                  description={`Older requests are not loaded yet. Load more to look further back.${
                    elsewhere
                      ? ` ${elsewhere} loaded ${elsewhere === 1 ? 'request matches' : 'requests match'} in other views.`
                      : ''
                  }`}
                  action={
                    <>
                      <Button
                        disabled={query.isFetchingNextPage}
                        onClick={(event) => {
                          // It goes when requests come: the focus stays in
                          // the pane.
                          keepFocus(event.currentTarget);
                          void query.fetchNextPage();
                        }}
                      >
                        {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
                      </Button>
                      {showInAll}
                      {filtered && (
                        <Button onClick={clearFilters}>Clear filters</Button>
                      )}
                    </>
                  }
                />
              ) : items.length === 0 && elsewhere > 0 ? (
                <Empty
                  title={`No requests in ${tabLabel(tab)} match “${search}”`}
                  description={`${elsewhere} ${elsewhere === 1 ? 'request matches' : 'requests match'} in other views.`}
                  action={
                    <>
                      {showInAll}
                      <Button onClick={clearFilters}>Clear filters</Button>
                    </>
                  }
                />
              ) : items.length === 0 && filtered ? (
                <Empty
                  title="No requests match these filters"
                  description={`Clear the ${
                    search && clusterFilter !== 'all'
                      ? 'search and the cluster filter'
                      : search
                        ? 'search'
                        : 'cluster filter'
                  } to see every request in this view.`}
                  action={<Button onClick={clearFilters}>Clear filters</Button>}
                />
              ) : items.length === 0 ? (
                <Empty
                  title={EMPTY_TITLE[tab] ?? 'No requests yet'}
                  description={
                    EMPTY_DESCRIPTION[tab] ??
                    'Writes from the console and from agents wait here for review.'
                  }
                  action={
                    tab !== 'approved' &&
                    tab !== 'done' && (
                      <Link className="button secondary" to="/console">
                        Open console
                      </Link>
                    )
                  }
                />
              ) : (
                <ul
                  className="ar-list"
                  aria-label="Approval inbox"
                  tabIndex={-1}
                >
                  {items.map((approval) => (
                    <li key={approval.id}>
                      <RequestRow
                        approval={approval}
                        cluster={clusterById.get(approval.cluster_id)}
                        selected={selected === approval.id}
                        onSelect={() => setSelected(approval.id)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {query.isFetchNextPageError && (
                <ErrorPanel
                  error={query.error}
                  retry={() => void query.fetchNextPage()}
                />
              )}
              {query.hasNextPage && items.length > 0 && (
                <Button
                  className="ar-more"
                  disabled={query.isFetchingNextPage}
                  onClick={(event) => {
                    // After the last page it goes: the focus stays in the
                    // pane, never on the page.
                    keepFocus(event.currentTarget);
                    void query.fetchNextPage();
                  }}
                >
                  {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </Button>
              )}
            </div>
            <section className="ar-detail-pane" aria-label="Query approval">
              {selected ? (
                <ApprovalDetail
                  key={selected}
                  id={selected}
                  narrow={narrow}
                  onClose={back}
                  note={notes[selected] ?? ''}
                  setNote={(note) =>
                    setNotes((notes) => ({ ...notes, [selected]: note }))
                  }
                />
              ) : (
                <Empty
                  title="Select a request to review"
                  description="Choose a request from the list to see what it changes."
                />
              )}
            </section>
||||||| base
      <TabBar
        className="ar-tabs"
        value={tab}
        onChange={setTab}
        items={TABS.map((value) => ({
          value,
          label: (
            <span>
              {tabLabel(value)}{' '}
              <span className="muted">
                {counts.data?.items.filter(
                  (item) =>
                    value === 'all' ||
                    (value === 'mine'
                      ? item.requester.id === user?.id
                      : item.status === value),
                ).length ?? '—'}
                {counts.data?.next_cursor ? '+' : ''}
              </span>
            </span>
          ),
        }))}
      >
        <div className="ar-split">
          <div className="ar-list-pane" ref={listPane} tabIndex={-1}>
            <p className="ar-count" role="status">
              {query.isPending
                ? 'Loading requests…'
                : !query.data
                  ? 'Requests are unavailable.'
                  : search
                    ? `${items.length} of ${loaded.length} match “${search}”`
                    : `${loaded.length} ${loaded.length === 1 ? 'request' : 'requests'}`}
            </p>
            {query.isPending ? (
              <Skeleton />
            ) : query.error ? (
              <ErrorPanel
                error={query.error}
                retry={() => {
                  void query.refetch();
                  if (counts.isError) void counts.refetch();
                }}
              />
            ) : items.length === 0 ? (
              <Empty
                title={
                  tab === 'pending'
                    ? 'Nothing waiting for review'
                    : 'No matching requests'
                }
                description="Writes from the console and from agents wait here for review."
                action={
                  <Link className="button secondary" to="/console">
                    Open console
                  </Link>
                }
              />
            ) : (
              <ul className="ar-list" aria-label="Approval inbox" tabIndex={-1}>
                {items.map((approval) => (
                  <li key={approval.id}>
                    <RequestRow
                      approval={approval}
                      cluster={clusterById.get(approval.cluster_id)}
                      selected={selected === approval.id}
                      onSelect={() => setSelected(approval.id)}
                    />
                  </li>
                ))}
              </ul>
            )}
            {query.isFetchNextPageError && (
              <ErrorPanel
                error={query.error}
                retry={() => void query.fetchNextPage()}
              />
            )}
            {query.hasNextPage && (
              <Button
                className="ar-more"
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </Button>
            )}
=======
      <TabBar
        className="ar-tabs"
        value={tab}
        onChange={setTab}
        items={TABS.map((value) => ({
          value,
          label: (
            <span>
              {tabLabel(value)}{' '}
              <span className="muted">{countFor(value) ?? '—'}</span>
            </span>
          ),
        }))}
      >
        <div className="ar-split">
          <div className="ar-list-pane" ref={listPane} tabIndex={-1}>
            <p className="ar-count" role="status">
              {query.isPending
                ? 'Loading requests…'
                : !query.data
                  ? 'Requests are unavailable.'
                  : `${query.hasNextPage ? items.length + ' of ' : ''}${total ?? '—'} ${reviewable ? 'for your review' : total === 1 ? 'request' : 'requests'}`}
              {filtered && (
                <Button variant="ghost" onClick={clear}>
                  Clear filters
                </Button>
              )}
            </p>
            {query.isPending ? (
              <Skeleton />
            ) : query.error && !query.isFetchNextPageError ? (
              <ErrorPanel
                error={query.error}
                retry={() => void query.refetch()}
              />
            ) : items.length === 0 ? (
              <Empty
                title={
                  filtered
                    ? 'No matching requests'
                    : tab === 'pending'
                      ? 'Nothing waiting for review'
                      : tab === 'approved'
                        ? 'No approved requests'
                        : tab === 'mine'
                          ? 'You have no requests'
                          : 'No requests yet'
                }
                description={
                  filtered
                    ? 'Try another search or clear filters.'
                    : 'Writes from the console and from agents wait here for review.'
                }
                action={
                  !filtered && (
                    <Link className="button secondary" to="/console">
                      Open console
                    </Link>
                  )
                }
              />
            ) : (
              <ul className="ar-list" aria-label="Approval inbox" tabIndex={-1}>
                {items.map((approval) => (
                  <li key={approval.id}>
                    <RequestRow
                      approval={approval}
                      cluster={clusterById.get(approval.cluster_id)}
                      selected={selected === approval.id}
                      onSelect={() => setSelected(approval.id)}
                    />
                  </li>
                ))}
              </ul>
            )}
            {query.isFetchNextPageError && (
              <ErrorPanel
                error={query.error}
                retry={() => void query.fetchNextPage()}
              />
            )}
            {query.hasNextPage && !query.isFetchNextPageError && (
              <Button
                className="ar-more"
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </Button>
            )}
>>>>>>> theirs
          </div>
        </TabBar>
      )}
    </div>
  );
}

/** Who asked: an agent with the person it acts for, or the person. */
function Requester({
  approval,
}: {
  approval: Pick<Approval, 'agent' | 'requester'>;
}) {
  if (!approval.agent)
    return <ActorBadge kind="human" name={approval.requester.name} />;
  return (
    <>
      <ActorBadge
        kind="agent"
        name={`${approval.agent.name}${approval.agent.id ? '' : ' (deleted)'}`}
      />
      <span className="ar-for">
        for <span className="ar-person">{approval.requester.name}</span>
      </span>
    </>
  );
}

function RequestRow({
  approval,
  cluster,
  selected,
  onSelect,
}: {
  approval: Approval;
  cluster: Cluster | undefined;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      id={`row-${approval.id}`}
      className="ar-row"
<<<<<<< ours
      // Its name: "Review", its reason, then when it was asked and when it
      // expires (or ended), each with the exact time (DESIGN.md, "Dates
      // and times"), which tells one row from another. The button's own id
      // stands for its label, "Review".
      aria-label="Review"
      aria-labelledby={`row-${approval.id} request-${approval.id} asked-${approval.id} end-${approval.id}`}
||||||| base
      aria-label="Review"
      aria-describedby={`request-${approval.id}`}
=======
      aria-label={`Review ${approval.reason} · ${approval.cluster_name} · ${approval.id}`}
      aria-describedby={`request-${approval.id}`}
>>>>>>> theirs
      aria-pressed={selected}
      data-environment={cluster?.environment}
      onClick={onSelect}
    >
      <span className="ar-row-line">
        <RequestState status={approval.status} />
        <strong className="ar-row-reason" id={`request-${approval.id}`}>
          {approval.reason}
        </strong>
      </span>
      <span className="ar-row-line ar-row-who">
        <Requester approval={approval} />
        <span className="ar-row-age" id={`asked-${approval.id}`}>
          <span className="sr-only">Asked </span>
          <RelativeTime value={approval.created_at} inControl />
        </span>
      </span>
      <span className="ar-row-line ar-row-meta">
        {cluster && <EnvBadge environment={cluster.environment} />}
        <span className="ar-row-cluster" title={approval.cluster_name}>
          {approval.cluster_name}
        </span>
        <RiskMeter risk={approval.analysis.risk} compact />
        <RequestEnd approval={approval} id={`end-${approval.id}`} />
      </span>
      {approval.error && (
        <span className="ar-row-line ar-row-error">{approval.error}</span>
      )}
    </button>
  );
}

/** In a list row: when it expires while it can still run, else how it ended. */
function RequestEnd({ approval, id }: { approval: Approval; id: string }) {
  // The state badge already says "Approved — not run yet" or "Running".
  if (awaitsAction(approval))
    return (
      <span className="ar-row-end" id={id}>
        <ExpiryTime value={approval.expires_at} inControl />
      </span>
    );
  if (approval.status === 'executing') return null;
  const ended = endedAt(approval);
  if (!ended) return null;
  // "Ran just now", "Failed 3 min ago".
  return (
    <span className="ar-row-end" id={id}>
      {ended.label} <RelativeTime value={ended.at} sentence inControl />
    </span>
  );
}

function ExpiryNotice({ expiresAt }: { expiresAt: string }) {
  const now = useNow(1000);
  // The countdown ticks on screen and is read on demand; it is not a live
  // region, or a screen reader would hear it every minute.
  return (
    <>
      <span className="approval-expiry">
        <ExpiryTime value={expiresAt} every={1000} />
      </span>
      <span className="sr-only" role="status">
        {expiryNews(expiresAt, now)}
      </span>
    </>
  );
}

function ApprovalDetail({
  id,
  narrow,
  onClose,
  note,
  setNote,
}: {
  id: string;
  narrow: boolean;
  onClose: () => void;
  note: string;
  setNote: (note: string) => void;
}) {
  const path = `/approvals/${id}`;
  const approval = useQuery({
    queryKey: ['api', path],
    queryFn: ({ signal }) => request<Approval>(path, { signal }),
    refetchOnMount: 'always',
    refetchInterval: (query) =>
      query.state.data?.status === 'executing' ? 2000 : false,
  });
  // The request on its own names the tab: "Request 3f2a91c0 · Approvals".
  usePageTitle(
    approval.data
      ? `Request ${id.slice(0, 8)} · Approvals`
      : approval.error
        ? 'Request not loaded · Approvals'
        : null,
  );
  const user = useUser();
  // Re-render once at the moment of expiry so review/execute controls are
  // withdrawn on time; the visible countdown lives in <ExpiryNotice />.
  const [now, setNow] = useState(() => Date.now());
  const expiresAt = approval.data?.expires_at;
  useEffect(() => {
    if (!expiresAt) return;
    const delay = Date.parse(expiresAt) - Date.now();
    setNow(Date.now());
    if (!Number.isFinite(delay) || delay <= 0 || delay > 2_147_483_000) return;
    const timer = setTimeout(() => setNow(Date.now()), delay + 20);
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const cluster = useResource<Cluster>(
    `/clusters/${approval.data?.cluster_id}`,
    !!approval.data,
  );
  if (approval.isPending)
    return (
      <div className="ar-loading">
        <Skeleton />
      </div>
    );
  if (approval.error)
    return (
      <div className="ar-loading">
        {isMissing(approval.error) ? (
          // A bad or old link, or a request this person may not open: the
          // server answers the same, so the screen says both. Retrying
          // cannot help.
          <Empty
            title="This request is not here (or you cannot see it)"
            description="It may never have existed, or only its requester and the admins of its cluster can open it."
            action={
              <Button onClick={onClose}>
                <ArrowLeft size={15} aria-hidden="true" /> All requests
              </Button>
            }
          />
        ) : (
          <ErrorPanel error={approval.error} />
        )}
      </div>
    );
  return (
    <Decision
      data={approval.data}
      cluster={cluster.data}
      now={now}
      userId={user?.id}
      narrow={narrow}
      onClose={onClose}
      note={note}
      setNote={setNote}
      refetch={async () => (await approval.refetch()).data}
    />
  );
}

/** One request as a decision: the state and next action, who asked and
 * why, what changes, the statement and its checks, what happened, and the
 * actions in a bar that stays in view. */
function Decision({
  data,
  cluster,
  now,
  userId,
  narrow,
  onClose,
  note,
  setNote,
  refetch,
}: {
  data: Approval;
  cluster: Cluster | undefined;
  now: number;
  userId: string | undefined;
  narrow: boolean;
  onClose: () => void;
  note: string;
  setNote: (note: string) => void;
  refetch: () => Promise<Approval | undefined>;
}) {
  // The request opens as its own view (a click, a link, or the window
  // narrowing with one open): its title takes the focus, as the row that
  // had it is hidden. In two panes the focus stays in the list.
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!narrow) return;
    const active = document.activeElement;
    if (!active || active === document.body || !active.checkVisibility())
      title.current?.focus();
  }, [narrow]);
  const id = data.id;
  const [confirming, setConfirmingState] = useState<
    'execute' | 'run' | 'withdraw' | null
  >(null);
  // No toasts: the header and the timeline already say what happened, and a
  // failure is explained in place, above the bar.
  const action = useAction<Approval | { id: string; metadata_pending: true }>(
    '',
    { quietErrors: true },
  );
  const receiptPending =
    action.data?.id === id &&
    'metadata_pending' in action.data &&
    data.status !== 'executed';
  const cache = useQueryClient();
  const preview = usePreview(data);
  const compact = useMedia(COMPACT_DECISION);
  // On a compact bar the note opens on demand; a note with text stays open.
  const [noteOpen, setNoteOpen] = useState(false);
  // Reject was pressed without a note: the field says why it is needed.
  const [noteAsked, setNoteAsked] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const setConfirming = (kind: 'execute' | 'run' | 'withdraw' | null) => {
    if (kind) setNoteAsked(false);
    setConfirmingState(kind);
  };
  const showNote = !compact || noteOpen || !!note.trim() || noteAsked;
  const noteMissing = noteAsked && !note.trim();
  const openNote = () => {
    setNoteOpen(true);
    // The field mounts on this render; focus it once it is there.
    requestAnimationFrame(() => noteRef.current?.focus());
  };
  const reject = () => {
    if (!note.trim()) {
      setNoteAsked(true);
      openNote();
      return;
    }
    act('reject', { note });
  };
  // One action at a time: a second click cannot send a second request
  // before the screen has caught up with the first.
  const lock = useRef(false);
  // An action that failed says why, here, until the request changes again.
  const [failure, setFailure] = useState<{
    text: string;
    status: Approval['status'];
  } | null>(null);
  const failureRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (failure) failureRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [failure]);
  const act = (target: string, body?: unknown) => {
    if (lock.current) return;
    lock.current = true;
    // Any other action moves on from the note that Reject asked for.
    if (target !== 'reject') setNoteAsked(false);
    setFailure(null);
    // The control that started it; focus stays near it as the screen changes.
    const control = document.activeElement;
    const before = data.status;
    action.mutate(
      { path: `/approvals/${id}/${target}`, body },
      {
        onSuccess: () => setConfirming(null),
        onError: async (error) => {
          setConfirming(null);
          // Show what is true now, in the detail and in the list.
          const fresh = await refetch();
          void cache.invalidateQueries({ queryKey: ['api', 'approvals'] });
          setFailure({
            // Say what happened meanwhile, not only that it failed.
            text: [
              message(error),
              fresh && fresh.status !== before ? whatHappened(fresh) : null,
            ]
              .filter(Boolean)
              .join(' '),
            status: fresh?.status ?? 'pending',
          });
        },
        onSettled: () => {
          lock.current = false;
          keepFocus(control);
        },
      },
    );
  };
  const live = Date.parse(data.expires_at) > now,
    mine = data.requester.id === userId,
    admin = cluster?.my_access === 'admin';
  // Unknown until the cluster has loaded: say nothing about permission yet.
  const adminKnown = cluster ? admin : undefined;
  const canReview = !mine && admin && data.status === 'pending' && live;
  const canExecute =
    data.status === 'approved' &&
    (mine || data.reviewer?.id === userId) &&
    live;
  const canWithdraw =
    mine && (data.status === 'pending' || data.status === 'approved') && live;
  // Only the requester and cluster admins can open a request at all.
  const canPreview = (mine || admin) && live;
  const previewFirst = needsPreview(data);
  // A deleted agent's request can only be rejected, or left to expire.
  const agentDeleted = !!data.agent && data.agent.id === null;
  const offerPreview =
    canPreview && previewFirst && data.status === 'pending' && !agentDeleted;
  const step = nextStep(data, {
    live,
    mine,
    admin: adminKnown,
    canExecute,
    canWithdraw,
  });
  const ended = endedAt(data);
  // A write that failed is explained once, in the timeline.
  const shownFailure =
    failure?.status === data.status && data.status !== 'failed'
      ? failure
      : null;
  const hasBar =
    !receiptPending && (canReview || canExecute || canWithdraw || offerPreview);
  const readers = data.agent
    ? `The requester and the agent ${data.agent.name} can read this note.`
    : 'The requester can read this note.';
  const busy = action.isPending || preview.busy;
  return (
    <div
      className="ar-decision"
      data-focus-return
      data-verdict={step.verdict ?? 'none'}
      data-environment={cluster?.environment}
      data-compact={compact || undefined}
    >
      {/* On a compact screen the top line stays as a slim status while the
          title and the rest of the header scroll away with the body. */}
      <header className="ar-header">
        <div className="ar-header-top">
          {narrow && (
            <Button
              variant="ghost"
              size="small"
              aria-label="All requests"
              onClick={onClose}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span className="ar-tool-word">All requests</span>
            </Button>
          )}
          <RequestState
            status={receiptPending ? 'executed' : data.status}
            size="md"
          />
          <RiskMeter risk={data.analysis.risk} compact={compact} />
          <span className="ar-header-tools">
            <Link
              className="button ghost small"
              to={`/approvals?id=${id}`}
              aria-label="Permalink to this approval"
            >
              <Link2 size={14} aria-hidden="true" />
              <span className="ar-tool-word">Permalink</span>
            </Link>
            {!narrow && (
              <Button aria-label="Close approval" onClick={onClose}>
                <X size={16} />
              </Button>
            )}
          </span>
        </div>
        {/* Focus lands here when the control that opened a dialog is gone. */}
        <h2 className="ar-title" tabIndex={-1} data-focus-target ref={title}>
          {receiptPending ? 'Write completed' : step.title}
        </h2>
        <p className="ar-next" role={receiptPending ? 'status' : undefined}>
          {receiptPending
            ? 'The database confirmed the write. The receipt is unavailable. Do not run this write again.'
            : step.detail}
        </p>
      </header>
      <div className="ar-body approval-scroll">
        <section className="ar-who" aria-label="Who asked">
          <p className="ar-who-line">
            <span className="ar-label">Asked by</span>
            <Requester approval={data} />
            <span className="ar-email">{data.requester.email}</span>
          </p>
          <p className="ar-where">
            {cluster && <EnvBadge environment={cluster.environment} />}
            <strong className="ar-cluster">{data.cluster_name}</strong>
            {cluster && (
              <span className="muted">
                {cluster.engine === 'mysql' ? 'MySQL' : 'PostgreSQL'}
              </span>
            )}
            <span className="ar-sep" aria-hidden="true" />
            <span className="muted">
              Asked <RelativeTime value={data.created_at} sentence />
            </span>
            {/* A separator only before something. */}
            {awaitsAction(data) ? (
              <>
                <span className="ar-sep" aria-hidden="true" />
                <ExpiryNotice expiresAt={data.expires_at} />
              </>
            ) : (
              ended && (
                <>
                  <span className="ar-sep" aria-hidden="true" />
                  <span className="approval-expiry">
                    {ended.label} <DateTime value={ended.at} />
                  </span>
                </>
              )
            )}
          </p>
          <blockquote className="ar-reason">
            <p>{data.reason}</p>
          </blockquote>
        </section>
        <ChangesSection approval={data} notice={preview.notice} />
        <div className="ar-pair">
          <StatementSection
            sql={data.sql}
            rewritten={data.analysis.rewritten_sql}
          />
          <ChecksSection
            analysis={data.analysis}
            clusterId={data.cluster_id}
            decided={data.status !== 'pending'}
          />
        </div>
        <Timeline approval={data} live={live} />
      </div>
      {shownFailure && (
        <div
          className="callout danger ar-failure"
          role="alert"
          ref={failureRef}
        >
          {shownFailure.text}
        </div>
      )}
      {hasBar && (
        <footer
          className="ar-bar approval-actions"
          aria-label="Decision"
          data-compact={compact || undefined}
        >
          {canReview && showNote && (
            <div className="ar-note-field" id={`note-${id}`}>
              <Field
                label="Review note"
                hint={`Required when rejecting a request. ${readers}`}
              >
                <textarea
                  ref={noteRef}
                  value={note}
                  aria-invalid={noteMissing || undefined}
                  aria-describedby={
                    noteMissing ? `note-error-${id}` : undefined
                  }
                  onChange={(e) => {
                    setNote(e.target.value);
                    // Written once, the note is no longer missing; emptying
                    // it again does not repeat the alert until Reject asks.
                    if (e.target.value.trim()) setNoteAsked(false);
                  }}
                  rows={1}
                />
              </Field>
              {noteMissing && (
                <FormError id={`note-error-${id}`}>
                  Write why you reject it, then press Reject again.
                </FormError>
              )}
            </div>
          )}
          <div className="ar-buttons">
            {canReview && previewFirst && (
              <p className="approval-blocked" id={`approve-blocked-${id}`}>
                {agentDeleted
                  ? 'The agent that asked was deleted: reject it, or let it expire.'
                  : compact
                    ? 'Preview it before you approve it.'
                    : 'Preview it before you approve it. Nothing has run yet.'}
              </p>
            )}
            <div className="ar-button-row">
              {canReview && compact && !note.trim() && (
                <Button
                  variant="ghost"
                  className="ar-note-toggle"
                  aria-expanded={showNote}
                  aria-controls={showNote ? `note-${id}` : undefined}
                  onClick={() => {
                    if (showNote) {
                      setNoteOpen(false);
                      setNoteAsked(false);
                    } else openNote();
                  }}
                >
                  <MessageSquarePlus size={15} aria-hidden="true" />
                  {showNote ? 'Hide note' : 'Add note'}
                </Button>
              )}
              {canWithdraw && (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => setConfirming('withdraw')}
                >
                  Withdraw request
                </Button>
              )}
              {canReview && (
                <>
                  {/* Reject needs a note: without one it asks for it. */}
                  <Button variant="danger" disabled={busy} onClick={reject}>
                    {action.isPending ? 'Saving…' : 'Reject'}
                  </Button>
                  {/* A compact bar leaves out what cannot be used yet. */}
                  {!(compact && previewFirst) && (
                    <>
                      <Button
                        disabled={busy || previewFirst}
                        aria-describedby={
                          previewFirst ? `approve-blocked-${id}` : undefined
                        }
                        onClick={() => setConfirming('run')}
                      >
                        Approve and run
                      </Button>
                      <Button
                        variant={previewFirst ? 'secondary' : 'primary'}
                        disabled={busy || previewFirst}
                        aria-describedby={
                          previewFirst ? `approve-blocked-${id}` : undefined
                        }
                        onClick={() => act('approve', { note })}
                      >
                        {action.isPending ? 'Saving…' : 'Approve'}
                      </Button>
                    </>
                  )}
                </>
              )}
              {offerPreview && (
                <Button
                  variant="primary"
                  disabled={busy}
                  aria-describedby={
                    canReview && compact ? `approve-blocked-${id}` : undefined
                  }
                  onClick={() => {
                    setNoteAsked(false);
                    preview.ask();
                  }}
                >
                  {preview.busy ? 'Previewing…' : 'Preview'}
                </Button>
              )}
              {canExecute && (
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => setConfirming('execute')}
                >
                  Run approved write
                </Button>
              )}
            </div>
          </div>
        </footer>
      )}
      {preview.dialog}
      <Confirm
        open={confirming === 'execute'}
        onOpenChange={(open) => setConfirming(open ? 'execute' : null)}
        title="Run this approved write?"
        confirmLabel="Run write"
        description={`This runs the approved SQL on ${data.cluster_name}. The server checks the current policy and access again.`}
        busy={action.isPending}
        busyLabel="Running…"
        onConfirm={() => act('execute')}
      />
      <Confirm
        open={confirming === 'run'}
        onOpenChange={(open) => setConfirming(open ? 'run' : null)}
        title="Approve and run this write?"
        confirmLabel="Approve and run"
        description={`This approves the request and runs it on ${data.cluster_name} at once. ${boundText(data.preview?.bound_to, data.status)}`}
        busy={action.isPending}
        busyLabel="Running…"
        onConfirm={() => act('approve', { note, run: true })}
      />
      <Confirm
        open={confirming === 'withdraw'}
        onOpenChange={(open) => setConfirming(open ? 'withdraw' : null)}
        title="Withdraw this request?"
        confirmLabel="Withdraw request"
        danger
        description={`Nobody can approve or run it after this${
          data.agent
            ? `, and the agent ${data.agent.name} sees it as withdrawn`
            : ''
        }. This cannot be undone.`}
        busy={action.isPending}
        busyLabel="Withdrawing…"
        onConfirm={() => act('withdraw')}
      />
    </div>
  );
}

/** What happened to the request, in order, with the result and the receipt
 * where they belong. */
function Timeline({ approval, live }: { approval: Approval; live: boolean }) {
  const steps = timelineOf(approval, live);
  // No heading without steps under it.
  if (steps.length === 0) return null;
  return (
    <section className="ar-timeline" aria-label="What happened">
      <h3 className="ar-section-title">What happened</h3>
      <ol>
        {steps.map((step) => (
          <li key={step.key} data-state={step.state}>
            <span className="ar-dot" aria-hidden="true" />
            <div className="ar-step">
              <p className="ar-step-head">
                <strong>{step.label}</strong>
                {step.state === 'current' && (
                  <span className="sr-only"> (now)</span>
                )}
                {step.at && (
                  <span className="muted">
                    <RelativeTime value={step.at} />
                  </span>
                )}
                {step.by && <span className="ar-step-by">{step.by}</span>}
              </p>
              {step.text && <p className="ar-step-text">{step.text}</p>}
              {step.note && (
                <blockquote className="ar-step-note">
                  <p>{step.note}</p>
                </blockquote>
              )}
              <StepDetail step={step} approval={approval} />
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function StepDetail({ step, approval }: { step: Step; approval: Approval }) {
  if (step.key === 'receipt' && approval.status === 'executed')
    return <ReceiptSection approval={approval} />;
  if (step.key !== 'run') return null;
  if (approval.result) return <ApprovalResult result={approval.result} />;
  if (!approval.error) return null;
  if (isEffectChanged(approval))
    return (
      <div className="callout danger" role="alert">
        <div>
          <strong>The data changed after the approval.</strong>
          <p>{approval.error}</p>
          <p>
            Nothing was written, and this request cannot run again. To make the
            change, ask again:{' '}
            {approval.agent
              ? `the agent ${approval.agent.name} can propose the write again,`
              : 'make a new request,'}{' '}
            and review its new preview.
          </p>
        </div>
      </div>
    );
  if (approval.error_code === 'approved_above_limit')
    return (
      <div className="callout danger" role="alert">
        <div>
          <strong>The row limit was lowered after the approval.</strong>
          <p>{approval.error}</p>
          <p>
            Nothing ran, and this request cannot run again. Once the
            cluster&rsquo;s row limit allows the change, ask again
            {approval.agent
              ? ` or let the agent ${approval.agent.name} ask`
              : ''}
            .
          </p>
        </div>
      </div>
    );
  if (approval.error_code === 'outcome_unknown')
    return (
      <div className="callout danger" role="alert">
        <div>
          <strong>Nobody knows whether the write ran.</strong>
          <p>{approval.error}</p>
          <p>
            This request cannot run again. Check the data on the database before
            you ask again
            {approval.agent
              ? ` or let the agent ${approval.agent.name} ask`
              : ''}
            : the change may already be there.
          </p>
        </div>
      </div>
    );
  return (
    <div className="callout danger" role="alert">
      {approval.error}
    </div>
  );
}
