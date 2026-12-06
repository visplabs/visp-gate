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
      {total > 0 && (
        <div
          className="ov-split"
          role="img"
          aria-label={`Of ${counted(total, 'statement')} in 24 hours: ${allowed} let through and did not fail, ${data.errors_24h} failed on the database, ${data.blocked_24h} stopped`}
        >
          {allowed > 0 && (
            <i
              data-verdict="allowed"
              style={{ flexGrow: allowed }}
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

/** The page's one primary action, once what decides it is read. */
function useLead(admin: boolean, setup: ReturnType<typeof useSetup>) {
  const reviews = useReviews(),
    agents = useResource<Page<Agent>>(AGENTS_PATH);
  const lead = (): Lead | undefined => {
    const reads = [reviews.mine, reviews.inbox, reviews.clusters];
    if (reads.some((read) => read.isPending)) return;
    // Needs you shows the reviews only when all its reads answered.
    if (reads.every((read) => !read.error) && reviews.waiting.length)
      return 'review';
    if (admin && setup.status === 'loading') return;
    if (setup.status === 'shown') return 'setup';
    if (agents.isPending) return;
    if (agents.data && agents.data.items.length === 0) return 'agent';
    return 'console';
  };
  return lead();
}

export function OverviewPage() {
  const query = useResource<Overview>('/overview'),
    user = useUser();
  const admin = user?.org_role === 'admin';
  const setup = useSetup(admin);
  const lead = useLead(admin, setup);
  // The demo is offered to whoever sets the workspace up.
  const active = useActivity(admin);
  if (query.isPending || query.error)
    return (
      <>
        <Heading primary={lead === 'console'} />
        {query.isPending ? (
          <Skeleton />
        ) : (
          <ErrorPanel error={query.error!} retry={() => void query.refetch()} />
        )}
      </>
    );
  const data = query.data;
  return (
    <div className="ov">
      <Heading primary={lead === 'console'} />
      {admin && <SetupChecklist setup={setup} primary={lead === 'setup'} />}
      {active === false && <DemoCard />}
      <AgentActivity primary={lead === 'agent'} />
      <GateTiles data={data} />
      <div className="ov-columns">
        <div className="ov-main">
          <NeedsYou primary={lead === 'review'} />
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
