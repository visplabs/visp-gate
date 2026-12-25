import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Plus,
  LayoutGrid,
  List,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { DiscoveredResources } from '../discovery/resources';
import type {
  Cluster,
  Project,
  ResourcePage,
  Page,
  HistoryEntry,
} from '../../api/types';
import { useResource } from '../../lib/query';
import { useUser } from '../auth/session';
import { rememberProject } from '../../lib/remembered-project';
import {
  Badge,
  Button,
  Empty,
  ErrorPanel,
  Picker,
  Skeleton,
  SteadyLabel,
  TabBar,
  SegmentedControl,
} from '../../components/ui';
import { AddCluster } from './forms';
import { ClusterCollection } from './collection';
import { cloudName, engineName } from '../../lib/cloud';
import { useAddressText, useClearFilters } from '../../lib/filters';
const healthOrder = ['down', 'degraded', 'unknown', 'healthy'];
/** The filters a list of this many clusters or fewer keeps behind one
 * button: there is little to filter. */
export const FEW_CLUSTERS = 8;
/** The list's filters, as they are kept in the address. */
const FILTERS = [
  'q',
  'environment',
  'engine',
  'provider',
  'health',
  'project_id',
] as const;
export function Clusters() {
  const [params, setParams] = useSearchParams();
  const clusters = useResource<{ items: Cluster[] }>('/clusters'),
    projects = useResource<{ items: Project[] }>('/projects');
  const user = useUser();
  // The viewer's last runs; dry runs are left out by the server.
  const history = useResource<Page<HistoryEntry>>(
    '/history?kind=query,approved_write&limit=200',
  );
  const discovered = useResource<ResourcePage>(
    '/discovery/resources?limit=1',
    user?.org_role === 'admin',
  );
  const tab =
    user?.org_role === 'admin' && params.get('tab') === 'discovered'
      ? 'discovered'
      : 'managed';
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    // "all" is a picker's "no filter"; typed in the search it is a search.
    if (value === '' || (value === 'all' && key !== 'q')) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  };
  const search = params.get('q') ?? '',
    environment = params.get('environment') ?? 'all',
    engine = params.get('engine') ?? 'all',
    provider = params.get('provider') ?? 'all',
    health = params.get('health') ?? 'all',
    view = params.get('view') ?? 'table',
    sort = params.get('sort') ?? 'name';
  const setSearch = (value: string) => update('q', value),
    setEnvironment = (value: string) => update('environment', value),
    setEngine = (value: string) => update('engine', value),
    setProvider = (value: string) => update('provider', value),
    setHealth = (value: string) => update('health', value),
    setView = (value: string) => update('view', value);
  const adding = params.get('add') === 'true',
    setAdding = (value: boolean) => update('add', value ? 'true' : '');
  // "all" in the address, typed by hand or from an old bookmark, is no
  // filter, as for the other filters.
  const projectId =
    params.get('project_id') === 'all' ? null : params.get('project_id');
  const searchField = useRef<HTMLInputElement>(null);
  const searchText = useAddressText(search, setSearch);
  // With few clusters the filters wait behind one button, unless the page
  // was opened with a filter: then they show as they always did. The shape
  // is chosen once per visit, when the count is first known, and kept: a
  // count that changes later never swaps the controls under the person.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const clearFilters = useClearFilters(
    FILTERS,
    () => searchField.current,
    () => {
      // Clearing is a choice of every project, kept for the list.
      rememberProject(user?.id, 'all');
      // The focus goes to the search: it must be on the page.
      setFiltersOpen(true);
    },
  );
  const active = FILTERS.filter((key) =>
    key === 'q' ? !!params.get('q') : params.has(key),
  ).length;
  const filteredList = active > 0;
  const count = clusters.data?.items.length;
  const [shape, setShape] = useState<'full' | 'compact'>();
  if (shape === undefined && count !== undefined)
    setShape(filteredList || count > FEW_CLUSTERS ? 'full' : 'compact');
  const compact = shape === 'compact';
  const items = useMemo(() => {
    const needle = search.toLowerCase();
    return (
      clusters.data?.items
        .filter(
          (c) =>
            (!projectId || c.project_id === projectId) &&
            `${c.name} ${c.host} ${Object.values(c.tags).join(' ')}`
              .toLowerCase()
              .includes(needle) &&
            (environment === 'all' || environment === c.environment) &&
            (engine === 'all' || engine === c.engine) &&
            (provider === 'all' || provider === c.provider) &&
            (health === 'all' || health === c.health.status),
        )
        .sort((a, b) =>
          sort === 'health'
            ? healthOrder.indexOf(a.health.status) -
                healthOrder.indexOf(b.health.status) ||
              a.name.localeCompare(b.name)
            : a.name.localeCompare(b.name),
        ) ?? []
    );
  }, [
    clusters.data,
    projectId,
    search,
    environment,
    engine,
    provider,
    health,
    sort,
  ]);
  const filter = (
    value: string,
    onChange: (value: string) => void,
    label: string,
    values: string[],
  ) => (
    <Picker
      value={value}
      onChange={onChange}
      label={label}
      options={[
        { value: 'all', label: `All ${label.toLowerCase()}` },
        ...values.map((value) => ({
          value,
          label:
            ({ ...cloudName, ...engineName } as Record<string, string>)[
              value
            ] ?? value.charAt(0).toUpperCase() + value.slice(1),
        })),
      ]}
    />
  );
  // The six filters of the list.
  const filterControls = (
    <>
      <div className="search-input">
        <Search size={16} />
        <input
          ref={searchField}
          aria-label="Search clusters"
          placeholder="Search name or host…"
          {...searchText}
        />
      </div>
      <Picker
        value={projectId ?? 'all'}
        onChange={(value) => {
          // Choosing here is a choice to keep for the list.
          rememberProject(user?.id, value);
          update('project_id', value);
        }}
        label="Filter project"
        options={[
          { value: 'all', label: 'All projects' },
          ...(projects.data?.items ?? []).map((project) => ({
            value: project.id,
            label: project.name,
          })),
        ]}
      />
      {filter(environment, setEnvironment, 'Environments', [
        'production',
        'staging',
        'development',
      ])}
      {filter(engine, setEngine, 'Engines', ['postgres', 'mysql'])}
      {filter(provider, setProvider, 'Clouds', [
        'aws',
        'gcp',
        'azure',
        'onprem',
        'other',
      ])}
      {filter(health, setHealth, 'Health states', [
        'healthy',
        'degraded',
        'down',
        'unknown',
      ])}
    </>
  );
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>
            Clusters{' '}
            <span className="heading-count">
              {clusters.data
                ? items.length === clusters.data.items.length
                  ? clusters.data.items.length
                  : `${items.length} of ${clusters.data.items.length}`
                : '—'}
            </span>
          </h1>
          <p>Your databases, with access and health in one place.</p>
        </div>
        {user?.org_role === 'admin' && (
          <Button variant="primary" onClick={() => setAdding(true)}>
            <Plus size={16} />
            Add cluster
          </Button>
        )}
      </div>
      <TabBar
        value={tab}
        onChange={(value) => {
          const next = new URLSearchParams(params);
          next.set('tab', value);
          setParams(next, { replace: true });
        }}
        items={[
          { value: 'managed', label: 'Connected' },
          ...(user?.org_role === 'admin'
            ? [
                {
                  value: 'discovered',
                  label: (
                    <span className="inline">
                      <SteadyLabel>Discovered</SteadyLabel>{' '}
                      <Badge tone="info">
                        {discovered.data?.counts.new ?? '—'}
                      </Badge>
                    </span>
                  ),
                },
              ]
            : []),
        ]}
      >
        {tab === 'discovered' ? (
          <DiscoveredResources />
        ) : (
          <>
            <div className="filterbar">
              {compact && (
                <Button
                  className="filters-toggle"
                  aria-expanded={filtersOpen}
                  aria-controls="cluster-filters"
                  aria-label={active ? `Filters, ${active} active` : 'Filters'}
                  onClick={() => setFiltersOpen(!filtersOpen)}
                >
                  <SlidersHorizontal size={16} aria-hidden />
                  Filters{' '}
                  {active > 0 && (
                    <span className="filters-count" aria-hidden>
                      {active}
                    </span>
                  )}
                </Button>
              )}
              {/* Behind the button the six filters are one group that
                  shows and hides; otherwise they sit in the bar as they
                  always did. */}
              {/* Until the count is known, neither shows. */}
              {shape === undefined ? null : compact ? (
                <div
                  id="cluster-filters"
                  className="cluster-filters"
                  hidden={!filtersOpen}
                >
                  {filterControls}
                </div>
              ) : (
                filterControls
              )}
              <Picker
                value={sort}
                onChange={(value) => update('sort', value)}
                label="Sort clusters"
                options={[
                  { value: 'name', label: 'Name A–Z' },
                  { value: 'health', label: 'Needs attention first' },
                ]}
              />
              <SegmentedControl
                label="Cluster view"
                value={view}
                onChange={setView}
                items={[
                  {
                    value: 'cards',
                    label: <LayoutGrid size={16} />,
                    accessibleLabel: 'Card view',
                  },
                  {
                    value: 'table',
                    label: <List size={16} />,
                    accessibleLabel: 'Table view',
                  },
                ]}
              />
            </div>
            {clusters.isPending || projects.isPending ? (
              <Skeleton />
            ) : clusters.error || projects.error ? (
              <ErrorPanel
                error={clusters.error ?? projects.error}
                retry={() => {
                  void clusters.refetch();
                  void projects.refetch();
                }}
              />
            ) : items.length === 0 && filteredList ? (
              <Empty
                title="No clusters match these filters"
                description="Clear the filters to see every cluster you can reach."
                action={<Button onClick={clearFilters}>Clear filters</Button>}
              />
            ) : items.length === 0 ? (
              <Empty
                title="No clusters yet"
                description="Add a database to your workspace to query it through the gate."
                action={
                  user?.org_role === 'admin' && (
                    <Button onClick={() => setAdding(true)}>Add cluster</Button>
                  )
                }
              />
            ) : (
              <ClusterCollection
                items={items}
                projects={projects.data?.items ?? []}
                history={history.data?.items ?? []}
                view={view}
              />
            )}
          </>
        )}
      </TabBar>
      <AddCluster open={adding} onOpenChange={setAdding} />
    </>
  );
}
