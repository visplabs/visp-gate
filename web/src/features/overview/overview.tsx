import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { counted } from '../../lib/utils';
import { clusterListPath } from '../../lib/workspace';
import { ArrowUpRight, ChevronRight, Radar } from 'lucide-react';
import type {
  Agent,
  Approval,
  Cluster,
  HistoryEntry,
  Page,
} from '../../api/types';
import { useResource } from '../../lib/query';
import {
  EnvBadge,
  ErrorPanel,
  HealthBadge,
  Skeleton,
} from '../../components/ui';
import { VerdictChip } from '../../components/ui/verdict';
import { CommandLine } from '../../components/ui/command-line';
import { DEMO_AGENT, DEMO_GUIDE, DEMO_START } from '../../lib/demo';
import { useUser } from '../auth/session';
import { SetupChecklist, useSetup } from './setup';
import { MyWork, NeedsYou, useReviews } from './my-work';
import { allowedCount, gateTiles, type Overview } from './model';
import { AgentActivity, AGENTS_PATH } from './agents';

/** What the page's one primary action is: the first review waiting, else
 * setup's next step while setup shows, else connecting a first agent, else
 * the console. */
type Lead = 'review' | 'setup' | 'agent' | 'console';

function Heading({ primary = false }: { primary?: boolean }) {
  return (
    <div className="page-heading ov-heading">
      <div>
        <h1 id="ov-title" tabIndex={-1}>
          Workspace overview
        </h1>
        <p>What the gate did, and what needs you.</p>
      </div>
      <Link
        to="/console"
        className={`button ${primary ? 'primary' : 'secondary'}`}
      >
        Open console <ArrowUpRight size={16} aria-hidden />
      </Link>
    </div>
  );
}

/** What the gate did: one tile per verdict the API can count, each with
 * the time it covers. */
function GateTiles({ data }: { data: Overview }) {
  const tiles = gateTiles(data);
  const allowed = allowedCount(data);
  const total = data.queries_24h;
  const other = data.running_24h + data.unknown_24h + data.cancelled_24h;
  const outcomes = `${data.running_24h} running, ${data.unknown_24h} unknown, ${data.cancelled_24h} cancelled`;
  return (
    <section className="ov-gate" aria-labelledby="ov-gate-title">
      <div className="ov-section-head">
        <h2 id="ov-gate-title">At the gate</h2>
        <span className="ov-count">
          {total
            ? `${counted(total, 'statement')} in the last 24 hours`
            : 'No statement reached the gate in 24 hours'}
        </span>
      </div>
      <ul className="ov-tiles">
        {tiles.map((tile) => (
          <li key={tile.verdict}>
            <Link
              className="ov-tile"
              to={tile.to}
              data-verdict={tile.verdict}
              data-zero={tile.count === 0 || undefined}
            >
              <span className="ov-tile-top">
                <VerdictChip verdict={tile.verdict} size="md" />
                <span className="ov-tile-window">
                  <span className="sr-only">, </span>
                  {tile.window}
                </span>
              </span>
              <span className="ov-tile-number">
                {tile.count.toLocaleString('en')}
              </span>
              <span className="ov-tile-meaning">{tile.meaning}</span>
              {tile.note && <span className="ov-tile-note">{tile.note}</span>}
            </Link>
          </li>
        ))}
      </ul>
      {other > 0 && <p className="ov-count">{outcomes}</p>}
      {total > 0 && (
        <div
          className="ov-split"
          role="img"
          aria-label={`Of ${counted(total, 'statement')} in 24 hours: ${allowed} completed successfully, ${data.errors_24h} failed on the database, ${data.blocked_24h} stopped, ${outcomes}`}
        >
          {allowed > 0 && (
            <i
              data-verdict="allowed"
              style={{ flexGrow: allowed }}
              aria-hidden
            />
          )}
          {other > 0 && (
            <i
              style={{ flexGrow: other, background: 'var(--label-tertiary)' }}
              aria-hidden
            />
          )}
          {data.errors_24h > 0 && (
            <i
              data-verdict="failed"
              style={{ flexGrow: data.errors_24h }}
              aria-hidden
            />
          )}
          {data.blocked_24h > 0 && (
            <i
              data-verdict="blocked"
              style={{ flexGrow: data.blocked_24h }}
              aria-hidden
            />
          )}
        </div>
      )}
    </section>
  );
}

const SEVERITY: Record<string, number> = { down: 0, degraded: 1 };

/** Down and degraded databases, apart from the review list. */
function DatabaseHealth({ data }: { data: Overview }) {
  const troubled = data.unhealthy_clusters
    .filter((cluster) => cluster.health.status in SEVERITY)
    .sort(
      (a, b) =>
        (SEVERITY[a.health.status] ?? 2) - (SEVERITY[b.health.status] ?? 2),
    );
  return (
    <section className="ov-health" aria-labelledby="ov-health-title">
      <div className="ov-section-head">
        <h2 id="ov-health-title">Database health</h2>
        {/* Every database, whichever project the cluster list keeps. */}
        <Link to={clusterListPath('all')} className="ov-head-link">
          All databases
        </Link>
      </div>
      {data.clusters_total > 0 && (
        <dl className="ov-health-counts">
          {(
            [
              ['healthy', 'Healthy', data.healthy],
              ['degraded', 'Degraded', data.degraded],
              ['down', 'Down', data.down],
              ['unknown', 'Not checked', data.unknown],
            ] as const
          ).map(([status, word, n]) => (
            <div key={status} data-status={status} data-zero={!n || undefined}>
              <dt>
                <span className={`status-dot ${status}`} aria-hidden />
                {word}
              </dt>
              <dd>{n}</dd>
            </div>
          ))}
        </dl>
      )}
      {data.clusters_total === 0 ? (
        <p className="ov-calm">No database is connected yet.</p>
      ) : troubled.length ? (
        <ul className="ov-health-list">
          {troubled.map((cluster: Cluster) => (
            <li key={cluster.id}>
              <Link to={`/clusters/${cluster.id}?tab=health`}>
                <strong className="ov-health-name">{cluster.name}</strong>
                <span className="ov-health-why">
                  <EnvBadge environment={cluster.environment} />
                  {cluster.health.error ?? 'Slow to answer'}
                </span>
                <HealthBadge
                  status={cluster.health.status}
                  latency={cluster.health.latency_ms}
                />
              </Link>
            </li>
          ))}
        </ul>
      ) : data.healthy !== data.clusters_total ? (
        <p className="ov-calm">
          Health unknown for {counted(data.unknown, 'database')}.
        </p>
      ) : (
        <p className="ov-calm">
          {data.clusters_total === 1
            ? 'Your database answers the gate.'
            : `All ${counted(data.clusters_total, 'database')} answer the gate.`}
        </p>
      )}
    </section>
  );
}

function Discovery({ data }: { data: NonNullable<Overview['discovery']> }) {
  const changed = data.new + data.gone + data.drifted;
  return (
    <Link className="ov-discovery" to="/clusters?tab=discovered">
      <Radar size={16} aria-hidden />
      <span>
        <strong>Discovery</strong>
        <span>
          {changed
            ? `${data.new} new, ${data.gone} gone, ${data.drifted} drifted`
            : 'No new, gone or drifted resources'}
        </span>
      </span>
      <ChevronRight size={16} aria-hidden />
    </Link>
  );
}

/** A workspace where nothing has run and nobody asked for a write: the
 * demo shows what the gate does, with the commands to start it. */
function DemoCard() {
  return (
    <section className="ov-demo" aria-labelledby="ov-demo-title">
      <div className="ov-section-head">
        <h2 id="ov-demo-title">Try the demo</h2>
      </div>
      <p>
        Nothing has gone through the gate yet. The demo runs its own gate with a
        shop database and an agent, on this computer: in about five minutes you
        see a blocked statement, a masked column and a write that waits for you.
      </p>
      <ol className="ov-demo-steps">
        <li>
          <span>In a new, empty directory, start it:</span>
          <CommandLine
            command={DEMO_START}
            label="the command that starts the demo"
          />
        </li>
        <li>
          <span>Then, in the same directory, let its agent work:</span>
          <CommandLine
            command={DEMO_AGENT}
            label="the command that runs the demo agent"
          />
        </li>
      </ol>
      <p className="ov-demo-more">
        It needs Docker. <Link to={DEMO_GUIDE}>Read the demo guide</Link> for
        what to look at and how to remove it.
      </p>
    </section>
  );
}

/** Whether the workspace has had any activity: a query, or a request for a
 * write. Undefined while that is read, also while a remembered answer from
 * an earlier visit is read again: it may be out of date. */
function useActivity(enabled: boolean) {
  const history = useResource<Page<HistoryEntry>>('/history?limit=1', enabled),
    approvals = useResource<Page<Approval>>('/approvals?limit=1', enabled);
  if (!enabled || history.error || approvals.error) return true;
  const unsure = (read: typeof history | typeof approvals) =>
    !read.data || (read.isFetching && !read.isFetchedAfterMount);
  if (unsure(history) || unsure(approvals)) return undefined;
  if (!history.data || !approvals.data) return undefined;
  return history.data.items.length > 0 || approvals.data.items.length > 0;
}

/** Whether a review waits: undefined until the reads of Needs you have
 * answered. Needs you shows the reviews only when all its reads answered. */
function reviewWaits(
  reviews: ReturnType<typeof useReviews>,
): boolean | undefined {
  const reads = [reviews.mine, reviews.inbox, reviews.clusters];
  if (reads.some((read) => read.isPending)) return;
  return reads.every((read) => !read.error) && reviews.waiting.length > 0;
}

/** How long the page waits for the reviews once its own read is in: then
 * it shows in the usual order, and a review that comes later moves Needs
 * you up once. */
const REVIEWS_GRACE_MS = 300;

/** Whether Needs you goes first: undefined until decided. It is decided
 * when the reviews have been read, or in the usual place when they have
 * not answered `REVIEWS_GRACE_MS` after `ready`. After that only a read
 * that worked changes it: a failed read keeps the place. */
function useReviewFirst(
  reviews: ReturnType<typeof useReviews>,
  ready: boolean,
) {
  const waits = reviewWaits(reviews);
  const failed = [reviews.mine, reviews.inbox, reviews.clusters].some(
    (read) => read.error,
  );
  const [first, setFirst] = useState<boolean | undefined>(undefined);
  if (waits !== undefined && (!failed || first === undefined)) {
    const next = !failed && waits;
    if (next !== first) setFirst(next);
  }
  const undecided = first === undefined;
  useEffect(() => {
    if (!ready || !undecided) return;
    const timer = setTimeout(() => setFirst(false), REVIEWS_GRACE_MS);
    return () => clearTimeout(timer);
  }, [ready, undecided]);
  return first;
}

/** What is in view of the box the page scrolls in: the part below the top
 * bar, which lies over the box. */
function viewOf(box: Element) {
  const { top, bottom } = box.getBoundingClientRect();
  const bar = document.querySelector('.topbar')?.getBoundingClientRect();
  return { top: Math.max(top, bar?.bottom ?? top), bottom };
}
/** Room left between what is scrolled into view and the view's edge. */
const EDGE = 16;
/** Scrolls `box` the least that shows `element` whole, or its top when it
 * is taller than the view. */
function reveal(element: Element, box: Element) {
  const view = viewOf(box),
    { top, bottom } = element.getBoundingClientRect();
  if (top >= view.top && bottom <= view.bottom) return;
  if (top < view.top || bottom - top > view.bottom - view.top - 2 * EDGE)
    box.scrollTop += top - view.top - EDGE;
  else box.scrollTop += bottom - view.bottom + EDGE;
}
/** Before a move: the control in the section that has the focus, and
 * whether the section was in view. */
function measure(holder: HTMLElement) {
  const box = holder.closest('main');
  const active = document.activeElement;
  const focus =
    active instanceof HTMLElement && holder.contains(active) ? active : null;
  if (!box) return { focus, seen: false };
  const view = viewOf(box);
  const { top, bottom } = (
    holder.firstElementChild ?? holder
  ).getBoundingClientRect();
  return { focus, seen: bottom > view.top && top < view.bottom };
}

/** Needs you is one section in one place of the component tree, shown in
 * one of two places of the page: its DOM node moves, so nothing in it is
 * built again (its state, the focus, the pointer stay), and the focus stays
 * on the same control. Where the page is after a move is decided by the
 * page as it was before the change, measured in the render, before React
 * changes the page:
 * - the focus was in the section: that control is kept in view;
 * - else the section was in view: it is shown below the top bar, its top
 *   first (moved up, the page goes to its top);
 * - else the scroll is left alone. */
function useMovable(first: boolean | undefined) {
  const [holder] = useState(() => {
    const element = document.createElement('div');
    element.className = 'ov-holder';
    return element;
  });
  const top = useRef<HTMLDivElement>(null),
    below = useRef<HTMLDivElement>(null),
    before = useRef<ReturnType<typeof measure>>(null);
  const placed = holder.parentElement;
  if (placed && placed !== (first ? top : below).current)
    before.current = measure(holder);
  useLayoutEffect(() => {
    const slot = (first ? top : below).current;
    if (!slot || holder.parentElement === slot) return;
    const box = slot.closest('main'),
      was = holder.parentElement && before.current;
    before.current = null;
    slot.append(holder);
    if (!box || !was) return;
    if (was.focus?.isConnected) {
      if (document.activeElement !== was.focus)
        was.focus.focus({ preventScroll: true });
      reveal(was.focus, box);
    } else if (was.seen) {
      if (first) box.scrollTop = 0;
      else reveal(holder.firstElementChild ?? holder, box);
    }
  });
  return { holder, top, below };
}

/** The page's one primary action, once what decides it is read. */
function useLead(
  admin: boolean,
  setup: ReturnType<typeof useSetup>,
  reviews: ReturnType<typeof useReviews>,
) {
  const waits = reviewWaits(reviews),
    agents = useResource<Page<Agent>>(AGENTS_PATH);
  const lead = (): Lead | undefined => {
    if (waits === undefined) return;
    if (waits) return 'review';
    if (admin && setup.status === 'loading') return;
    if (setup.status === 'shown') return 'setup';
    if (agents.isPending) return;
    if (agents.data && agents.data.items.length === 0) return 'agent';
    return 'console';
  };
  return lead();
}

export function OverviewPage() {
  const query = useResource<Overview>('/overview', true, 5000),
    user = useUser();
  const admin = user?.org_role === 'admin';
  const setup = useSetup(admin);
  const reviews = useReviews();
  const lead = useLead(admin, setup, reviews);
  // When a review waits, Needs you comes first, so its Review is on the
  // first screen; otherwise the order is as it was. The page waits for
  // the reviews only a moment after its own read (useReviewFirst).
  const reviewFirst = useReviewFirst(reviews, !!query.data);
  const needs = useMovable(reviewFirst);
  // The demo is offered to whoever sets the workspace up.
  const active = useActivity(admin);
  if (query.isPending || query.error || reviewFirst === undefined)
    return (
      <>
        <Heading primary={lead === 'console'} />
        {query.error ? (
          <ErrorPanel error={query.error} retry={() => void query.refetch()} />
        ) : (
          <Skeleton />
        )}
      </>
    );
  const data = query.data;
  const count = reviews.data?.counts?.reviewable ?? 0;
  const health = data.down + data.degraded + data.unknown;
  return (
    <div className="ov">
<<<<<<< ours
      <Heading primary={lead === 'console'} />
      {createPortal(
        <NeedsYou primary={lead === 'review'} reviews={reviews} />,
        needs.holder,
      )}
      <div ref={needs.top} className="ov-main ov-first" />
      {admin && <SetupChecklist setup={setup} primary={lead === 'setup'} />}
      {active === false && <DemoCard />}
      <AgentActivity primary={lead === 'agent'} />
      <GateTiles data={data} />
||||||| base
      <Heading />
      {admin && <SetupChecklist />}
      <AgentActivity />
      <GateTiles data={data} />
=======
      <Heading />
      {(count > 0 || health > 0) && (
        <nav aria-label="Needs attention" className="ov-section-head">
          {count > 0 && (
            <Link to="/approvals?reviewable=true">{count} to review</Link>
          )}
          {health > 0 && (
            <a href="#ov-health-title">
              Health · {data.down} down, {data.degraded} degraded,{' '}
              {data.unknown} unknown
            </a>
          )}
        </nav>
      )}
      {admin && <SetupChecklist />}
      <AgentActivity />
      {data.ok_24h == null ? (
        <p role="status">
          Statement totals are unavailable during the gateway upgrade.
        </p>
      ) : (
        <GateTiles data={data} />
      )}
>>>>>>> theirs
      <div className="ov-columns">
        <div className="ov-main">
          <div ref={needs.below} className="ov-holder" />
          <MyWork />
        </div>
        <aside className="ov-side" aria-label="Databases">
          <DatabaseHealth data={data} />
          {admin && data.discovery && <Discovery data={data.discovery} />}
        </aside>
      </div>
    </div>
  );
}
