import { useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus, LayoutGrid, List, Search } from 'lucide-react';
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
  const clearFilters = useClearFilters(
    ['q', 'environment', 'engine', 'provider', 'health', 'project_id'],
    () => searchField.current,
    // Clearing is a choice of every project, kept for the list.
    () => rememberProject(user?.id, 'all'),
  );
  const filteredList =
    !!params.get('q') ||
    ['environment', 'engine', 'provider', 'health', 'project_id'].some((key) =>
      params.has(key),
    );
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
