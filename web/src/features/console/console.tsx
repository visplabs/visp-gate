import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PanelLeft, WandSparkles, PanelRight } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { queryFailure, type FailureAction } from '../../lib/query-failure';
import type {
  Checked,
  Cluster,
  Fix,
  QueryResult,
  SchemaTree,
  Approval,
  Policy,
} from '../../api/types';
import { ApiError } from '../../api/errors';
import { request, json } from '../../api/client';
import { useAction, useResource } from '../../lib/query';
import {
  Button,
  ErrorPanel,
  Field,
  Confirm,
  Modal,
  Picker,
  Skeleton,
  Tip,
  Empty,
  EnvBadge,
  RunEndingBadge,
  VerdictChip,
} from '../../components/ui';
import { useToast } from '../../components/ui/toast';
import { message } from '../../lib/utils';
import { ClusterHeading } from '../../components/ui/cluster-heading';
import { SqlEditor } from './editor';
import { SchemaExplorer } from './schema-tree';
import { SafetyPanel } from './safety';
import { PreflightBar } from './preflight';
import { checkStatus, gate, preflightOf } from '../../lib/preflight';
import { Results } from './results';
import { QueryTabs } from './query-tabs';
import { QueryLibrary } from './query-library';
import { SplitHandle } from '../../components/ui/split-handle';
import {
  closeTab,
  loadDrafts,
  moveTab,
  starterQuery,
  type NoStarter,
  type QueryTab,
} from '../../lib/workspace';
import { shortcutLabel } from '../../lib/platform';
import { useUser } from '../auth/session';
import { withClientFixes } from '../../lib/optimize';
import { formatSql, formatUnavailable } from '../../lib/sql-format';
import { unknownTables } from '../../lib/schema-marks';
import { useMedia } from '../../lib/media';
/** Answers of a run that are the gate's decision, not a failure: the
 * pre-flight bar's answer is stale when one arrives. */
const GUARD_CODES: ReadonlySet<string> = new Set([
  'query_denied',
  'approval_required',
]);
/** The schema panel's search box. */
const SCHEMA_SEARCH = 'aria-label="Search schema"';
/** The width at which the schema and safety panels become drawers. */
const DRAWER_QUERY = '(max-width: 1100px)';
// Window shortcuts apply to the workspace while it owns the keyboard.
const inOverlay = (event: KeyboardEvent) =>
  event.target instanceof Element &&
  !!event.target.closest('[role="dialog"], [role="menu"], [role="listbox"]');
/** A tab holding `sql` that the person brought (a link, a fix, a favorite). */
const newTab = (index: number, sql: string): QueryTab => ({
  id: crypto.randomUUID(),
  name: `Query ${index}`,
  sql,
  savedSql: sql,
});
/** A tab the console makes: the starter query, or, while that is not known,
 * empty and waiting for it. */
const starterTab = (index: number, starter: string): QueryTab =>
  starter
    ? newTab(index, starter)
    : { ...newTab(index, ''), awaitingStarter: true };
function loadTabs(key: string): QueryTab[] {
  try {
    const tabs = loadDrafts(localStorage.getItem(key));
    return tabs.length ? tabs : [starterTab(1, '')];
  } catch {
    return [starterTab(1, '')];
  }
}
/** What an empty editor says, and why it has no starter query. */
function editorPlaceholder(
  missing: NoStarter | undefined,
  schemaFailed = false,
  policyFailed = false,
): string {
  const run = `Press ${shortcutLabel('Enter')} to run it.`;
  // Without a schema there is no table to pick.
  if (schemaFailed)
    return `The schema could not be read. Write a query here. ${run}`;
  // Without the policy no table is known to be allowed.
  if (policyFailed)
    return `The policy could not be read. Write a query here. ${run}`;
  if (missing === 'blocked')
    return `The policy blocks every table in this database. You can still write a query here. ${run}`;
  if (missing === 'none')
    return `This database has no tables yet. Write a query here. ${run}`;
  return `Write a query here, or pick a table in the schema. ${run}`;
}
export function ConsolePage() {
  const [params, setParams] = useSearchParams();
  const query = useResource<{ items: Cluster[] }>('/clusters');
  const cluster = query.data?.items.find(
    (c) => c.id === params.get('cluster_id'),
  );
  return (
    <>
      <div className="console-page-heading">
        {cluster ? (
          <ClusterHeading cluster={cluster} />
        ) : (
          <div>
            <h1>Query console</h1>
            <p>Explore your data with a safety check on every statement.</p>
          </div>
        )}
        <Picker
          value={cluster?.id ?? ''}
          onChange={(id) => setParams({ cluster_id: id })}
          options={
            query.data?.items.map((c) => ({
              value: c.id,
              label: `${c.name} · ${c.environment}`,
            })) ?? []
          }
          label="Choose cluster"
          emptyText={
            query.isPending
              ? 'Loading clusters…'
              : 'No clusters you can query yet. Add one from Clusters, or ask for a grant.'
          }
        />
      </div>
      {query.isPending ? (
        <Skeleton />
      ) : query.error ? (
        <ErrorPanel error={query.error} />
      ) : cluster ? (
        <ConsoleWorkspace
          key={cluster.id}
          cluster={cluster}
          initialSql={params.get('sql') ?? undefined}
        />
      ) : params.get('cluster_id') ? (
        // A link to a cluster that is gone, or that is not yours to query.
        <Empty
          title="This cluster is not in your list"
          description="It may have been removed, or you have no access to it. Choose a cluster above."
        />
      ) : (
        <Empty
          title="Choose a database to start"
          description="Select a cluster above to open its schema and guarded SQL editor."
        />
      )}
    </>
  );
}
export function ConsoleWorkspace({
  cluster,
  initialSql,
}: {
  cluster: Cluster;
  initialSql?: string;
}) {
  const center = useRef<HTMLDivElement>(null),
    barRef = useRef<HTMLDivElement>(null),
    editorPanel = useRef<HTMLDivElement>(null),
    resultsRef = useRef<HTMLDivElement>(null);
  const [editorMaximum, setEditorMaximum] = useState(640);
  const user = useUser();
  const policy = useResource<Policy>(`/clusters/${cluster.id}/policy`);
  const storageKey = `vda.tabs.${user?.id ?? 'anonymous'}.${cluster.id}`;
  // Format reads PostgreSQL only; elsewhere it is shown with the reason.
  const formatBlocked = formatUnavailable(cluster.engine);
  const [boot] = useState(() => {
    const loaded = loadTabs(storageKey);
    let activeId = '';
    try {
      activeId = localStorage.getItem(`${storageKey}.active`) ?? '';
    } catch {
      // Storage can be unavailable; fall back to the first tab.
    }
    if (initialSql) {
      // Reuse an identical draft instead of appending a duplicate on remount.
      const tab =
        loaded.find((item) => item.sql === initialSql) ??
        newTab(loaded.length + 1, initialSql);
      if (!loaded.includes(tab)) loaded.push(tab);
      activeId = tab.id;
    }
    return { tabs: loaded, active: activeId };
  });
  const [tabs, setTabs] = useState(boot.tabs),
    [active, setActive] = useState(boot.active),
    [rename, setRename] = useState(false),
    [closeConfirm, setCloseConfirm] = useState<'one' | 'others' | null>(null),
    [editorHeight, setEditorHeight] = useState(() =>
      Math.round((innerHeight - 160) * 0.4),
    ),
    [schemaOpen, setSchemaOpen] = useState(
      () => !matchMedia(DRAWER_QUERY).matches,
    ),
    [safetyOpen, setSafetyOpen] = useState(
      () => !matchMedia(DRAWER_QUERY).matches,
    ),
    [reasonOpen, setReasonOpen] = useState(false),
    [reason, setReason] = useState('');
  useLayoutEffect(() => {
    const element = center.current;
    if (!element) return;
    const measure = () => {
      const resultSpace = matchMedia('(max-width: 600px)').matches ? 340 : 280;
      const maximum = Math.max(140, element.clientHeight - resultSpace - 56);
      setEditorMaximum(maximum);
      setEditorHeight((value) => Math.max(140, Math.min(value, maximum)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  // The editor height is the height of the editor and the pre-flight bar
  // together. The bar keeps the height its sentence needs (it wraps on a
  // narrow screen) and is never cut; the editor gives way to it.
  const [barHeight, setBarHeight] = useState(48);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => setBarHeight(bar.offsetHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    measure();
    return () => observer.disconnect();
  }, []);
  const found = tabs.findIndex((tab) => tab.id === active);
  const index = found >= 0 ? found : 0;
  const current = tabs[index] ?? newTab(1, '');
  const sql = current.sql;
  const currentId = useRef(current.id);
  useLayoutEffect(() => {
    currentId.current = current.id;
  }, [current.id]);
  const importedSql = useRef(initialSql);
  useEffect(() => {
    if (initialSql && importedSql.current !== initialSql) {
      importedSql.current = initialSql;
      const tab = newTab(tabs.length + 1, initialSql);
      setTabs((tabs) => [...tabs, tab]);
      setActive(tab.id);
    }
  }, [initialSql, tabs.length]);
  const [debounced, setDebounced] = useState(sql);
  const toast = useToast(),
    cache = useQueryClient(),
    queryId = useRef<string | undefined>(undefined);
  const cancel = useAction('Cancellation requested'),
    approval = useAction<Approval>('Approval requested');
  const schema = useResource<SchemaTree>(`/clusters/${cluster.id}/schema`);
  // Built from this database's schema, so it never names a table that is
  // missing or blocked. It fails closed: nothing is offered unless the last
  // read of both the schema and the policy succeeded.
  const policyBlocks = policy.isSuccess ? policy.data.blocked_tables : null;
  const choice = useMemo(
    () =>
      schema.isSuccess && policyBlocks
        ? starterQuery(
            schema.data,
            policyBlocks,
            cluster.engine,
            cluster.engine === 'postgres' ? 'public' : cluster.database,
          )
        : { sql: '' },
    [
      schema.isSuccess,
      schema.data,
      policyBlocks,
      cluster.engine,
      cluster.database,
    ],
  );
  // While the policy is read again (it may just have changed), no new tab
  // is filled from the old one.
  const starter = policy.isFetching ? '' : choice.sql;
  useEffect(() => {
    if (!starter) return;
    setTabs((tabs) =>
      tabs.some((tab) => tab.awaitingStarter)
        ? tabs.map((tab) =>
            !tab.awaitingStarter
              ? tab
              : tab.sql
                ? { ...tab, awaitingStarter: false }
                : {
                    ...tab,
                    sql: starter,
                    savedSql: starter,
                    awaitingStarter: false,
                  },
          )
        : tabs,
    );
  }, [starter]);
  // Leading/trailing whitespace never changes the verdict, so it neither
  // restarts the debounce nor triggers another round trip.
  const analyzed = debounced.trim();
  const analyzedRef = useRef(analyzed);
  useLayoutEffect(() => {
    analyzedRef.current = analyzed;
  });
  useEffect(() => {
    if (sql.trim() === analyzed) return;
    const timer = setTimeout(() => setDebounced(sql), 250);
    return () => clearTimeout(timer);
  }, [sql, analyzed]);
  // Persisting every keystroke serializes all tabs; batch writes instead and
  // flush when the page is hidden or the console unmounts.
  const persist = useRef<() => void>(() => undefined);
  useEffect(() => {
    persist.current = () => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(tabs));
        localStorage.setItem(`${storageKey}.active`, current.id);
      } catch {
        toast('Drafts could not be saved in this browser.', 'error');
      }
      persist.current = () => undefined;
    };
    const timer = setTimeout(() => persist.current(), 500);
    return () => clearTimeout(timer);
  }, [tabs, storageKey, toast, current.id]);
  useEffect(() => {
    const flush = () => persist.current();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);
  const analysis = useQuery({
    queryKey: ['analysis', cluster.id, analyzed],
    queryFn: ({ signal }) =>
      request<Checked>(`/clusters/${cluster.id}/analyze`, {
        ...json('POST', { sql: analyzed }),
        signal,
      }),
    enabled: !!analyzed,
    // Revisiting recent text (undo, tab switch) reuses its analysis; the
    // server re-analyzes on every run, so a briefly stale panel is safe.
    staleTime: 15_000,
    // Keep the previous verdict visible while the next one loads, but never
    // across clusters.
    placeholderData: (previous, query) =>
      query?.queryKey[1] === cluster.id ? previous : undefined,
  });
  const running = useMutation({
    retry: false,
    mutationFn: ({
      sql,
      id,
    }: {
      sql: string;
      id: string;
      tabId: string;
      submittedAt: Date;
      readOnly: boolean;
    }) =>
      request<QueryResult>(
        `/clusters/${cluster.id}/query`,
        json('POST', { sql, query_id: id }),
      ),
    onSuccess: (_, variables) => {
      setTabs((tabs) =>
        tabs.map((tab) =>
          tab.id === variables.tabId
            ? { ...tab, savedSql: variables.sql }
            : tab,
        ),
      );
    },
    onError: (error, variables) => {
      // The gate decided otherwise when the query ran: the pre-flight bar
      // must not keep saying it can run.
      if (
        error instanceof ApiError &&
        GUARD_CODES.has(error.code) &&
        variables.sql.trim() === analyzedRef.current
      )
        void cache.invalidateQueries({ queryKey: ['analysis', cluster.id] });
    },
    onSettled: () => {
      queryId.current = undefined;
      void cache.invalidateQueries({ queryKey: ['api'] });
    },
  });
  // Keep one in-memory snapshot. A new run replaces it, and only the
  // submitting tab can display its rows or error.
  const submission =
    running.variables?.tabId === current.id ? running.variables : undefined;
  const analysisFresh =
    sql.trim() === analyzed &&
    !analysis.isFetching &&
    !analysis.isPlaceholderData &&
    !!analysis.data &&
    !analysis.error;
  // The server's pre-flight decides what the one button does; the verdict
  // must agree, and the answer must be for the text in the editor.
  const preflight = useMemo(
    () => preflightOf(analysis.data, cluster.my_access),
    [analysis.data, cluster.my_access],
  );
  const status = checkStatus({
    hasSql: !!sql.trim(),
    fresh: analysisFresh,
    failed: !!analysis.error,
    hasAnswer: !!analysis.data,
  });
  const can = gate({
    analysis: analysis.data,
    preflight,
    status,
    access: cluster.my_access,
    busy: running.isPending,
  });
  const run = () => {
    if (queryId.current) return;
    if (can.request) {
      setReasonOpen(true);
      return;
    }
    if (!can.run) return;
    const id = crypto.randomUUID();
    queryId.current = id;
    const statements = analysis.data?.statements ?? [];
    running.mutate({
      sql,
      id,
      tabId: current.id,
      submittedAt: new Date(),
      readOnly:
        statements.length > 0 &&
        statements.every(({ kind }) =>
          ['select', 'show', 'explain'].includes(kind),
        ),
    });
  };
  const runRef = useRef(run),
    cancelRef = useRef(() => {
      if (queryId.current)
        cancel.mutate({ path: `/queries/${queryId.current}/cancel` });
    });
  useEffect(() => {
    runRef.current = run;
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented || inOverlay(event)) return;
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        runRef.current();
      }
      if (event.key === 'Escape' && queryId.current) {
        event.preventDefault();
        cancelRef.current();
      }
    };
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', listener);
      if (queryId.current)
        void request(`/queries/${queryId.current}/cancel`, json('POST')).catch(
          () => undefined,
        );
    };
  }, []);
  // Stable and id-based so memoized children keep their props and an editor
  // echo can never write into a different tab than the one it belongs to.
  const updateSql = useCallback(
    (value: string) =>
      setTabs((tabs) =>
        tabs.some((tab) => tab.id === currentId.current && tab.sql !== value)
          ? tabs.map((tab) =>
              tab.id === currentId.current
                ? { ...tab, sql: value, awaitingStarter: false }
                : tab,
            )
          : tabs,
      ),
    [],
  );
  const insertSql = useCallback(
    (name: string) =>
      setTabs((tabs) =>
        tabs.map((tab) =>
          tab.id === currentId.current
            ? {
                ...tab,
                sql: `${tab.sql}${tab.sql.endsWith(' ') ? '' : ' '}${name}`,
                awaitingStarter: false,
              }
            : tab,
        ),
      ),
    [],
  );
  // A tab the person has focused is theirs: a starter arriving later would
  // land around the caret and merge with what they type next.
  const engageTab = useCallback(
    () =>
      setTabs((tabs) =>
        tabs.some((tab) => tab.id === currentId.current && tab.awaitingStarter)
          ? tabs.map((tab) =>
              tab.id === currentId.current
                ? { ...tab, awaitingStarter: false }
                : tab,
            )
          : tabs,
      ),
    [],
  );
  const addTab = () => {
    if (running.isPending) return;
    // Made from the editor (Ctrl+Alt+T while typing), the new tab is
    // empty and engaged: the person is about to type into it, so neither
    // the starter known now nor one arriving later lands in it.
    const typing = !!document.activeElement?.closest('.sql-editor');
    const tab = typing
      ? newTab(tabs.length + 1, '')
      : starterTab(tabs.length + 1, starter);
    setTabs((tabs) => [...tabs, tab]);
    setActive(tab.id);
  };
  const finishClose = (kind: 'one' | 'others') => {
    if (running.variables && (kind === 'others' ? !submission : submission))
      running.reset();
    if (kind === 'others') setTabs([current]);
    else {
      const next = closeTab(tabs, index, current.id);
      if (next.tabs.length) {
        setTabs(next.tabs);
        setActive(next.active);
      } else {
        const tab = starterTab(1, starter);
        setTabs([tab]);
        setActive(tab.id);
      }
    }
    setCloseConfirm(null);
  };
  const addTabRef = useRef(addTab);
  useEffect(() => {
    addTabRef.current = addTab;
  });
  useEffect(() => {
    const add = () => addTabRef.current();
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || inOverlay(event)) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.altKey &&
        event.key.toLowerCase() === 't'
      ) {
        event.preventDefault();
        addTabRef.current();
      }
    };
    const reorder = (event: Event) => {
      const { from, to } = (event as CustomEvent<{ from: number; to: number }>)
        .detail;
      setTabs((tabs) => moveTab(tabs, from, to));
    };
    window.addEventListener('vda:new-tab', add);
    window.addEventListener('keydown', keyboard);
    window.addEventListener('vda:reorder-tab', reorder);
    return () => {
      window.removeEventListener('vda:new-tab', add);
      window.removeEventListener('keydown', keyboard);
      window.removeEventListener('vda:reorder-tab', reorder);
    };
  }, []);
  const suggestions = useMemo(
    () => withClientFixes(analyzed, analysis.data, schema.data, cluster.engine),
    [analyzed, analysis.data, schema.data, cluster.engine],
  );
  // Tables the statement names that the schema as loaded does not have: a
  // warning beside the verdict, never a reason not to run.
  const unknown = useMemo(
    () =>
      unknownTables(
        analysis.data,
        schema.isSuccess ? schema.data : undefined,
        cluster.engine,
      ),
    [analysis.data, schema.isSuccess, schema.data, cluster.engine],
  );
  const freshRef = useRef(analysisFresh);
  useLayoutEffect(() => {
    freshRef.current = analysisFresh;
  });
  const applyFix = useCallback(
    (fix: Fix) => {
      // A fix is computed from the analyzed text; never overwrite newer edits.
      if (!freshRef.current) return;
      if (fix.action === 'replace') {
        updateSql(fix.sql);
        return;
      }
      const tab = newTab(tabs.length + 1, fix.sql);
      setTabs((tabs) => [...tabs, tab]);
      setActive(tab.id);
    },
    [updateSql, tabs.length],
  );
  const refetchAnalysis = analysis.refetch;
  const retryAnalysis = useCallback(
    () => void refetchAnalysis(),
    [refetchAnalysis],
  );
  const openReason = useCallback(() => setReasonOpen(true), []);
  const runNow = useCallback(() => runRef.current(), [runRef]);
  const cancelNow = useCallback(() => cancelRef.current(), [cancelRef]);
  // Below 1100 px the side panels are drawers over the editor. Only one
  // drawer is open at a time, and a narrowing window closes both, so the
  // editor and Run stay reachable.
  const drawer = useMedia(DRAWER_QUERY);
  const phone = useMedia('(max-width: 600px)');
  useEffect(() => {
    if (!drawer) return;
    setSchemaOpen(false);
    setSafetyOpen(false);
  }, [drawer]);
  // Find in schema (from a failed run) opens the schema at its search; any
  // other opening or closing of the panel ends that.
  const [findSchema, setFindSchema] = useState(false),
    [findTick, setFindTick] = useState(0);
  const showSchema = useCallback(
    (open: boolean) => {
      setSchemaOpen(open);
      setFindSchema(false);
      if (open && drawer) setSafetyOpen(false);
    },
    [drawer],
  );
  const closeSchema = useCallback(() => showSchema(false), [showSchema]);
  // The failure panel's actions each show their effect: the caret in the
  // editor, or the schema search (opening the panel when it is closed).
  const focusEditor = useCallback(
    () =>
      editorPanel.current?.querySelector<HTMLElement>('.cm-content')?.focus(),
    [],
  );
  useEffect(() => {
    // A drawer is a dialog: it puts focus in its search itself.
    if (!findSchema || drawer) return;
    document
      .querySelector<HTMLInputElement>(`input[${SCHEMA_SEARCH}]`)
      ?.focus();
  }, [findSchema, findTick, schemaOpen, drawer]);
  const findInSchema = useCallback(() => {
    showSchema(true);
    setFindSchema(true);
    setFindTick((tick) => tick + 1);
  }, [showSchema]);
  // Run again removes the panel that holds the button: focus stays in the
  // results area, which says the query is running and then shows its answer.
  const runAgain = useCallback(() => {
    resultsRef.current?.focus();
    runRef.current();
  }, []);
  // Dismiss removes the panel that holds the button, so focus moves the same way.
  const resetRun = running.reset;
  const dismissFailure = useCallback(() => {
    resultsRef.current?.focus();
    resetRun();
  }, [resetRun]);
  const showSafety = useCallback(
    (open: boolean) => {
      setSafetyOpen(open);
      if (open && drawer) setSchemaOpen(false);
    },
    [drawer],
  );
  const openSafety = useCallback(() => showSafety(true), [showSafety]);
  const preflightFix = preflight?.fix;
  const applyPreflightFix = useCallback(() => {
    if (preflightFix) applyFix(preflightFix);
  }, [preflightFix, applyFix]);
  return (
    <div
      style={
        {
          '--editor-height': `${editorHeight}px`,
          '--preflight-height': `${barHeight}px`,
        } as CSSProperties
      }
      className="console-workspace"
    >
      <div
        className={`console-layout ${schemaOpen ? '' : 'schema-hidden'} ${safetyOpen ? '' : 'safety-hidden'}`}
      >
        {schemaOpen && (
          <ConsolePanel
            name="Schema"
            drawer={drawer}
            onClose={closeSchema}
            initialFocus={findSchema ? `input[${SCHEMA_SEARCH}]` : undefined}
          >
            <SchemaExplorer
              onClose={drawer ? undefined : closeSchema}
              clusterId={cluster.id}
              engine={cluster.engine}
              onInsert={insertSql}
              onQuery={updateSql}
            />
          </ConsolePanel>
        )}
        <div className="console-center" ref={center}>
          <QueryTabs
            tabs={tabs}
            active={current.id}
            busy={running.isPending}
            onSelect={setActive}
            onNew={addTab}
            onClose={() =>
              current.sql !== current.savedSql
                ? setCloseConfirm('one')
                : finishClose('one')
            }
            onRename={() => setRename(true)}
            onMove={(direction) =>
              setTabs((tabs) => moveTab(tabs, index, index + direction))
            }
            onCloseOthers={() =>
              tabs.some(
                (tab) => tab.id !== current.id && tab.sql !== tab.savedSql,
              )
                ? setCloseConfirm('others')
                : finishClose('others')
            }
          />
          <div
            ref={editorPanel}
            className="console-editor"
            role="tabpanel"
            id="active-query-panel"
            aria-labelledby={`query-tab-${current.id}`}
          >
            <div className="editor-toolbar">
              <Button
                variant="ghost"
                aria-label="Toggle schema panel"
                aria-expanded={schemaOpen}
                onClick={() => showSchema(!schemaOpen)}
              >
                <PanelLeft size={16} />
              </Button>
              {formatBlocked ? (
                // Shown but unavailable, with the reason: `aria-disabled`
                // keeps it focusable, so the reason shows on the focus too.
                <Tip text={formatBlocked} said>
                  <Button
                    aria-label="Format SQL"
                    aria-disabled="true"
                    aria-describedby="format-why"
                    disabled={running.isPending}
                  >
                    <WandSparkles size={14} />
                    <span className="format-label">Format</span>
                    <span id="format-why" className="sr-only">
                      {formatBlocked}
                    </span>
                  </Button>
                </Tip>
              ) : (
                <Button
                  aria-label="Format SQL"
                  title="Format SQL"
                  disabled={running.isPending}
                  onClick={() => {
                    try {
                      updateSql(formatSql(sql, cluster.engine));
                    } catch (error) {
                      toast(message(error), 'error');
                    }
                  }}
                >
                  <WandSparkles size={14} />
                  <span className="format-label">Format</span>
                </Button>
              )}
              <QueryLibrary
                busy={running.isPending}
                clusterId={cluster.id}
                sql={sql}
                onRestore={(value) => {
                  const tab = newTab(tabs.length + 1, value);
                  setTabs((tabs) => [...tabs, tab]);
                  setActive(tab.id);
                }}
                onSaved={() =>
                  setTabs((tabs) =>
                    tabs.map((tab) =>
                      tab.id === current.id
                        ? { ...tab, savedSql: tab.sql }
                        : tab,
                    ),
                  )
                }
              />
              <Tip text="Toggle safety panel">
                <Button
                  variant="ghost"
                  className="icon"
                  aria-label="Toggle safety panel"
                  aria-expanded={safetyOpen}
                  onClick={() => showSafety(!safetyOpen)}
                >
                  <PanelRight size={16} />
                </Button>
              </Tip>
            </div>
            <SqlEditor
              value={sql}
              onChange={updateSql}
              onRun={() => runRef.current()}
              engine={cluster.engine}
              schema={schema.data}
              readOnly={running.isPending}
              placeholder={editorPlaceholder(
                choice.missing,
                schema.isError && !schema.data,
                policy.isError && !policy.data,
              )}
              starter={choice.sql}
              docId={current.id}
              docIds={tabs.map((tab) => tab.id)}
              onFocus={engageTab}
              wrap={phone}
            />
          </div>
          <div ref={barRef} className="preflight-row">
            <PreflightBar
              preflight={preflight}
              unknown={unknown}
              status={status}
              can={can}
              running={running.isPending}
              cancelling={cancel.isPending}
              environment={cluster.environment}
              clusterId={cluster.id}
              detailsOpen={safetyOpen && !drawer}
              onRun={runNow}
              onRequest={openReason}
              onApplyFix={applyPreflightFix}
              onCancel={cancelNow}
              onRetry={retryAnalysis}
              onDetails={openSafety}
            />
          </div>
          <SplitHandle
            value={editorHeight}
            onChange={setEditorHeight}
            minimum={140}
            maximum={editorMaximum}
          />
          <div
            className="console-results"
            ref={resultsRef}
            tabIndex={-1}
            role="region"
            aria-label="Query results"
          >
            {submission && running.data ? (
              <Results
                key={running.data.query_id}
                result={running.data}
                statement={submission.sql}
                ranAt={submission.submittedAt}
                stale={submission.sql.trim() !== sql.trim()}
              />
            ) : submission && running.isError ? (
              <QueryFailed
                error={running.error}
                readOnly={submission.readOnly}
                stale={submission.sql.trim() !== sql.trim()}
                emptied={!sql.trim()}
                runBlocked={
                  can.run || can.request
                    ? null
                    : status === 'checking' || status === 'updating'
                      ? 'Waiting for the safety check.'
                      : 'It cannot run now: the bar above says why.'
                }
                clusterId={cluster.id}
                onRun={runAgain}
                onEdit={focusEditor}
                onSchema={findInSchema}
                onCheck={retryAnalysis}
                onRequest={openReason}
                onDismiss={dismissFailure}
              />
            ) : (
              <div className="results-placeholder">
                <TerminalPlaceholder running={running.isPending} />
              </div>
            )}
          </div>
        </div>
        {safetyOpen && (
          <ConsolePanel
            name="Safety"
            drawer={drawer}
            onClose={() => setSafetyOpen(false)}
          >
            {!drawer && (
              <div className="side-panel-close">
                <Button
                  variant="ghost"
                  className="icon"
                  aria-label="Close safety panel"
                  onClick={() => setSafetyOpen(false)}
                >
                  <PanelRight size={16} />
                </Button>
              </div>
            )}
            <SafetyPanel
              analysis={analysis.data}
              maxRows={policy.data?.max_rows}
              pending={sql.trim() !== analyzed || analysis.isFetching}
              error={analysis.error}
              clusterId={cluster.id}
              retry={retryAnalysis}
              suggestions={suggestions}
              onApplyFix={applyFix}
              showVerdict={false}
            />
          </ConsolePanel>
        )}
      </div>
      <Modal open={rename} onOpenChange={setRename} title="Rename query tab">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const name = String(
              new FormData(event.currentTarget).get('name'),
            ).trim();
            if (name) {
              setTabs((tabs) =>
                tabs.map((tab) =>
                  tab.id === current.id ? { ...tab, name } : tab,
                ),
              );
              setRename(false);
            }
          }}
        >
          <Field label="Tab name">
            <input
              name="name"
              defaultValue={current.name}
              required
              maxLength={80}
            />
          </Field>
          <div className="dialog-actions">
            <Button type="submit" variant="primary">
              Rename tab
            </Button>
          </div>
        </form>
      </Modal>
      <Confirm
        open={!!closeConfirm}
        onOpenChange={(open) => {
          if (!open) setCloseConfirm(null);
        }}
        title="Discard changed query drafts?"
        confirmLabel="Discard drafts"
        description="These tabs have SQL changes since their last run or favorite. Closing removes their browser drafts."
        danger
        onConfirm={() => {
          if (closeConfirm) finishClose(closeConfirm);
        }}
      />
      <Modal
        open={reasonOpen}
        onOpenChange={setReasonOpen}
        title="Request query approval"
        description={`This write on ${cluster.name} requires review by another cluster administrator.`}
      >
        <EnvBadge environment={cluster.environment} />
        <pre
          className="sql-preview-block"
          tabIndex={0}
          aria-label="SQL preview"
        >
          {sql}
        </pre>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            approval.mutate(
              {
                path: '/approvals',
                body: { cluster_id: cluster.id, sql, reason },
              },
              {
                onSuccess: () => {
                  setReasonOpen(false);
                  setReason('');
                },
              },
            );
          }}
        >
          <Field label="Reason template">
            <Picker
              label="Reason template"
              value="custom"
              onChange={(value) => {
                if (value !== 'custom')
                  setReason(
                    value === 'support'
                      ? 'Support correction: [ticket]. Target rows verified with [SELECT]. Expected change: [count] rows.'
                      : 'Scheduled maintenance: [change]. Verified target and rollback plan: [details].',
                  );
              }}
              options={[
                { value: 'custom', label: 'Write a reason' },
                { value: 'support', label: 'Support correction' },
                { value: 'maintenance', label: 'Scheduled maintenance' },
              ]}
            />
          </Field>
          <p className="muted">
            Who can approve: another administrator on this cluster. You cannot
            approve your own request.
          </p>
          <Field
            label="Reason"
            hint="Explain the intended change and how you verified the target rows."
          >
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              rows={3}
            />
          </Field>
          <div className="dialog-actions">
            <Button onClick={() => setReasonOpen(false)}>Cancel</Button>
            <Button
              type="submit"
              variant="primary"
              disabled={approval.isPending || !reason.trim()}
            >
              {approval.isPending ? 'Requesting…' : 'Request approval'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
function ConsolePanel({
  name,
  drawer,
  onClose,
  initialFocus,
  children,
}: {
  name: 'Schema' | 'Safety';
  drawer: boolean;
  onClose: () => void;
  /** As a drawer: the element to focus when it opens. */
  initialFocus?: string;
  children: ReactNode;
}) {
  const panel = (
    <aside
      className={name === 'Schema' ? 'schema-column-panel' : 'safety-column'}
      aria-label={`${name} panel`}
    >
      {children}
    </aside>
  );
  return drawer ? (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      drawer
      initialFocus={initialFocus}
      className="console-panel-dialog"
      title={`${name} panel`}
      closeLabel={`Close ${name.toLowerCase()} panel`}
    >
      {panel}
    </Modal>
  ) : (
    panel
  );
}
function TerminalPlaceholder({ running }: { running: boolean }) {
  return (
    <div className="console-empty" role="status">
      <h2>{running ? 'Query in progress…' : 'No results yet'}</h2>
      <p>
        {running
          ? 'The gateway is executing your guarded SQL.'
          : 'Run a query to see its results here.'}
      </p>
    </div>
  );
}
/** A box whose content is larger than the box, so that it scrolls; read
 * again when `content` changes or the box is resized. */
function useScrolls<T extends HTMLElement>(content: unknown) {
  const ref = useRef<T>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const measure = () =>
      setScrolls(
        box.scrollHeight > box.clientHeight + 1 ||
          box.scrollWidth > box.clientWidth + 1,
      );
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [content]);
  return [ref, scrolls] as const;
}
/** A run that gave no result: its state (Failed, Cancelled, Outcome
 * unknown, or the gate's Blocked or Held), what happened, the database's
 * own words when they add something, and what can help. Running the same
 * SQL again is offered only when that can work. */
export function QueryFailed({
  error,
  stale = false,
  emptied = false,
  runBlocked = null,
  readOnly,
  clusterId,
  onRun,
  onEdit,
  onSchema,
  onCheck,
  onRequest,
  onDismiss,
}: {
  error: unknown;
  /** The SQL in the editor is no longer the SQL that failed. */
  stale?: boolean;
  /** The editor is empty now. */
  emptied?: boolean;
  /** Why Run again cannot run the same SQL now, or null when it can. */
  runBlocked?: string | null;
  /** The check before the run found only statements that read. When that is
   * not known, it is false: the write may have taken effect. */
  readOnly: boolean;
  clusterId: string;
  onRun: () => void;
  onEdit: () => void;
  onSchema: () => void;
  onCheck: () => void;
  onRequest: () => void;
  onDismiss?: () => void;
}) {
  const failure = queryFailure(error);
  // The gateway says itself that a COMMIT was not confirmed; any other
  // failure of a statement that is not known to only read gets the warning.
  const unconfirmed =
    error instanceof ApiError && error.code === 'outcome_unknown';
  const mayHaveWritten = !readOnly && !unconfirmed;
  // Neither is offered a one-press repeat: a second write could follow the
  // first. The database must be looked at first.
  const verifyFirst = mayHaveWritten || unconfirmed;
  // After an edit, "Run again" would run other SQL than the SQL that
  // failed, and "Request approval" would ask for that other SQL.
  const actions = failure.actions.filter(
    (name) =>
      !(stale && (name === 'run' || name === 'approval')) &&
      !(verifyFirst && name === 'run'),
  );
  const [detailRef, detailScrolls] = useScrolls<HTMLDivElement>(failure.detail);
  const action = (name: FailureAction) => {
    switch (name) {
      case 'run':
        return runBlocked ? (
          <>
            <Button disabled aria-describedby="query-failed-why">
              Run again
            </Button>
            <span id="query-failed-why" className="query-failed-why">
              {runBlocked}
            </span>
          </>
        ) : (
          <Button onClick={onRun}>Run again</Button>
        );
      case 'edit':
        return <Button onClick={onEdit}>Edit query</Button>;
      case 'schema':
        return <Button onClick={onSchema}>Find in schema</Button>;
      case 'check':
        return <Button onClick={onCheck}>Check again</Button>;
      case 'approval':
        return <Button onClick={onRequest}>Request approval</Button>;
      case 'health':
        return (
          <Link
            className="button secondary"
            to={`/clusters/${clusterId}?tab=health`}
          >
            Check health
          </Link>
        );
      case 'policy':
        return (
          <Link
            className="button secondary"
            to={`/clusters/${clusterId}?tab=policy`}
          >
            Open the policy
          </Link>
        );
      case 'history':
        return (
          <Link
            className="button secondary"
            to={`/history?cluster_id=${clusterId}`}
          >
            Open History
          </Link>
        );
    }
  };
  return (
    <div
      className={`callout query-failed ${failure.kind === 'failed' ? 'danger' : failure.kind === 'unknown' ? 'warning' : ''}`}
      data-failure={failure.kind}
      role={failure.kind === 'cancelled' ? 'status' : 'alert'}
    >
      <div className="query-failed-head">
        {failure.kind === 'blocked' || failure.kind === 'held' ? (
          <VerdictChip verdict={failure.kind} />
        ) : (
          <RunEndingBadge
            ending={failure.kind === 'failed' ? 'error' : failure.kind}
          />
        )}
        <strong>{failure.title}</strong>
      </div>
      {failure.detail && (
        // A long message scrolls inside its own box, so the hint and the
        // actions stay in view on a small screen.
        <div
          ref={detailRef}
          className="query-failed-detail"
          role="group"
          aria-label="Message"
          // A keyboard stop only when there is something to scroll.
          tabIndex={detailScrolls ? 0 : undefined}
        >
          {failure.detail}
        </div>
      )}
      <p className="query-error-hint">
        {
          // After an edit there is no Request approval button to point to.
          stale && failure.kind === 'held'
            ? 'A person must approve it before it runs.'
            : failure.hint
        }
      </p>
      {mayHaveWritten && (
        <p className="query-failed-effects">
          The write may have taken effect. Verify the database state before
          running it again.
        </p>
      )}
      {stale && (
        <p className="query-failed-stale">
          {emptied
            ? 'This was the answer for the SQL you have since cleared.'
            : 'This was the answer for the SQL before your edit. Run the new SQL with the button above.'}
        </p>
      )}
      <div className="query-failed-actions">
        {actions.map((name) => (
          <Fragment key={name}>{action(name)}</Fragment>
        ))}
        {/* A way out where a repeat is withheld or was not wanted; any other
            failure goes when the SQL is run again. */}
        {onDismiss && (verifyFirst || failure.kind === 'cancelled') && (
          <Button onClick={onDismiss}>Dismiss</Button>
        )}
      </div>
    </div>
  );
}
