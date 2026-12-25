import { useEffect, useMemo, useState } from 'react';
import {
  Search,
  Database,
  Terminal,
  ArrowRight,
  Command,
  BookOpen,
} from 'lucide-react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import type { Cluster, HistoryEntry, Page } from '../api/types';
import { useResource } from '../lib/query';
import { useUser } from '../features/auth/session';
import { useTheme } from '../lib/theme';
import { fuzzyScore } from '../lib/command';
import { counted } from '../lib/utils';
import { DOCS } from '../lib/docs';
import { Button, Modal, Skeleton, ErrorPanel } from './ui';
type Destination = { to: string; text: string };
const GROUPS = ['Pages', 'Actions', 'Clusters', 'Recent queries', 'Docs'];
export function CommandPalette({
  open,
  onOpenChange,
  pages,
  clusters,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  pages: Destination[];
  clusters: Cluster[];
}) {
  const [search, setSearch] = useState(''),
    [cursor, setCursor] = useState(0);
  // Each opening starts afresh: no old search, the first item chosen.
  const [shown, setShown] = useState(open);
  if (open !== shown) {
    setShown(open);
    if (open) {
      setSearch('');
      setCursor(0);
    }
  }
  const user = useUser(),
    navigate = useNavigate(),
    location = useLocation(),
    { resolved, setTheme } = useTheme();
  // Another page opened while it was open (Back in the browser): it goes.
  // The page writing its own address in place (a filter that waits for
  // typing to pause) is the same page: the palette stays.
  const navigationType = useNavigationType();
  const here = `${location.key} ${location.pathname}${location.search}`;
  const [openedAt, setOpenedAt] = useState({
    here,
    path: location.pathname,
  });
  const samePage =
    navigationType === 'REPLACE' && location.pathname === openedAt.path;
  if ((!open || samePage) && openedAt.here !== here)
    setOpenedAt({ here, path: location.pathname });
  useEffect(() => {
    if (open && here !== openedAt.here) onOpenChange(false);
  }, [open, here, openedAt, onOpenChange]);
  const history = useResource<Page<HistoryEntry>>(
    // Recent queries to open again: a dry run is not one.
    `/history?user_id=${user?.id}&kind=query,approved_write&limit=10`,
    open,
  );
  const items = useMemo(() => {
    const go = (to: string) => () => navigate(to);
    const clusterId =
      new URLSearchParams(location.search).get('cluster_id') ??
      location.pathname.match(/\/clusters\/([^/]+)/)?.[1];
    return [
      ...pages.map((page) => ({
        group: 'Pages',
        id: page.to,
        label: page.text,
        search: page.text,
        action: go(page.to),
      })),
      ...clusters.map((c) => ({
        group: 'Clusters',
        id: c.id,
        label: c.name,
        search: `${c.name} ${c.environment} ${c.host}`,
        action: go(`/console?cluster_id=${c.id}`),
      })),
      ...(history.data?.items ?? []).map((q) => ({
        group: 'Recent queries',
        id: q.id,
        label: q.sql,
        search: `${q.sql} ${q.cluster_name}`,
        action: go(
          `/console?cluster_id=${q.cluster_id}&sql=${encodeURIComponent(q.sql)}`,
        ),
      })),
      ...(user?.org_role === 'admin'
        ? [
            {
              group: 'Actions',
              id: 'add',
              label: 'Add cluster',
              search: 'Add cluster database',
              action: go('/clusters?add=true'),
            },
          ]
        : []),
      {
        group: 'Actions',
        id: 'new',
        label: 'New query tab',
        search: 'New query tab SQL',
        action: () => {
          if (document.getElementById('active-query-panel'))
            window.dispatchEvent(new Event('vda:new-tab'));
          else if (clusterId) navigate(`/console?cluster_id=${clusterId}`);
          else
            navigate(
              `/console${clusters[0] ? `?cluster_id=${clusters[0].id}` : ''}`,
            );
        },
      },
      {
        group: 'Actions',
        id: 'theme',
        label: 'Toggle theme',
        search: 'Toggle theme dark light',
        action: () => setTheme(resolved === 'dark' ? 'light' : 'dark'),
      },
      // The documents, last: they open the reader (I4 E10).
      ...DOCS.map((doc) => ({
        group: 'Docs',
        id: `doc-${doc.name}`,
        label: doc.title,
        search: `${doc.title} docs documentation ${doc.summary}`,
        action: go(`/help/${doc.name}`),
      })),
    ]
      .map((item) => ({ ...item, score: fuzzyScore(item.search, search) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) ||
          b.score - a.score,
      );
  }, [
    pages,
    clusters,
    history.data,
    search,
    user,
    location,
    navigate,
    resolved,
    setTheme,
  ]);
  const selected = Math.min(cursor, Math.max(0, items.length - 1));
  const run = (index: number) => {
    const item = items[index];
    if (!item) return;
    item.action();
    onOpenChange(false);
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      className="palette-dialog"
      // Opened from the keyboard with nothing focused: closing it puts
      // focus on the button that opens it, never on the page itself.
      returnFocusTo={() =>
        document.querySelector<HTMLElement>('.search-trigger')
      }
      title="Jump to a page or cluster"
      description="Pages, databases, recent queries, actions and documents. ↑ ↓ to choose, Enter to open."
    >
      <div className="palette-search">
        <Search size={20} />
        <input
          autoFocus
          role="combobox"
          aria-label="Search pages and clusters"
          aria-expanded={items.length > 0}
          aria-autocomplete="list"
          aria-controls="command-results"
          aria-activedescendant={
            items.length > 0 ? `command-${selected}` : undefined
          }
          placeholder="Search commands…"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setCursor(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const next =
                (selected +
                  (event.key === 'ArrowDown' ? 1 : -1) +
                  items.length) %
                Math.max(1, items.length);
              setCursor(next);
              // Back at the first: its group's name shows too.
              const option = document.getElementById(`command-${next}`);
              (next === 0
                ? (option?.parentElement?.firstElementChild ?? option)
                : option
              )?.scrollIntoView({ block: 'nearest' });
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              run(selected);
            }
          }}
        />
      </div>
      {/* How many results there are, or that there are none, said as
          they change. */}
      <p className="sr-only" role="status">
        {items.length ? counted(items.length, 'result') : 'No matches.'}
      </p>
      {items.length === 0 && (
        // Said once, by the status above.
        <p className="muted command-empty" aria-hidden="true">
          No matches. Try a page or cluster name.
        </p>
      )}
      <div
        className="command-results"
        id="command-results"
        role="listbox"
        aria-label="Commands"
      >
        {groupsOf(items).map(({ group, entries }) => (
          <div
            key={group}
            role="group"
            aria-labelledby={`command-group-${group.replace(/\s+/g, '-')}`}
          >
            <div
              className="command-section"
              id={`command-group-${group.replace(/\s+/g, '-')}`}
              role="presentation"
            >
              {group}
            </div>
            {entries.map(({ item, index }) => (
              <Button
                key={item.id}
                id={`command-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={selected === index}
                variant="ghost"
                className={selected === index ? 'command-selected' : ''}
                onClick={() => run(index)}
                title={item.label}
              >
                {item.group === 'Clusters' ? (
                  <Database size={16} />
                ) : item.group === 'Recent queries' ? (
                  <Terminal size={16} />
                ) : item.group === 'Actions' ? (
                  <Command size={16} />
                ) : item.group === 'Docs' ? (
                  <BookOpen size={16} />
                ) : (
                  <ArrowRight size={16} />
                )}
                <span>{item.label}</span>
                {selected === index && <kbd aria-hidden="true">↵</kbd>}
              </Button>
            ))}
          </div>
        ))}
      </div>
      <div className="command-more">
        {history.isPending && <Skeleton />}
        {history.error && (
          <ErrorPanel
            error={history.error}
            retry={() => void history.refetch()}
          />
        )}
      </div>
    </Modal>
  );
}
/** Results in their groups, each with its place in the whole list. */
function groupsOf<T extends { group: string }>(items: T[]) {
  const groups: { group: string; entries: { item: T; index: number }[] }[] = [];
  items.forEach((item, index) => {
    const last = groups[groups.length - 1];
    if (last?.group === item.group) last.entries.push({ item, index });
    else groups.push({ group: item.group, entries: [{ item, index }] });
  });
  return groups;
}
