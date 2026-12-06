import { History, Bookmark, BookmarkPlus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { params, request } from '../../api/client';
import type { HistoryEntry, Page } from '../../api/types';
import { useUser } from '../auth/session';
import { useToast } from '../../components/ui/toast';
import {
  Button,
  Confirm,
  Empty,
  ErrorPanel,
  Field,
  Modal,
  Skeleton,
  Tip,
} from '../../components/ui';
import { RelativeTime } from '../../components/ui/time';
import { runStatusWords } from '../../lib/history';
type Favorite = { id: string; name: string; sql: string };
/** A row of the library: a favorite, or a run with its time. */
type Item = Favorite & { at?: string };
function load(key: string): Favorite[] {
  try {
    const items: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(items)
      ? items.filter(
          (item): item is Favorite =>
            item &&
            typeof item.id === 'string' &&
            typeof item.name === 'string' &&
            typeof item.sql === 'string',
        )
      : [];
  } catch {
    return [];
  }
}
export function QueryLibrary({
  clusterId,
  sql,
  onRestore,
  onSaved,
  busy = false,
}: {
  busy?: boolean;
  clusterId: string;
  sql: string;
  onRestore: (sql: string) => void;
  onSaved: () => void;
}) {
  const user = useUser(),
    toast = useToast(),
    key = `vda.favorites.${user?.id}.${clusterId}`;
  const [mode, setMode] = useState<'history' | 'favorites' | null>(null),
    [search, setSearch] = useState(''),
    [saving, setSaving] = useState(false),
    [removing, setRemoving] = useState<Favorite | null>(null),
    [favorites, setFavorites] = useState(() => load(key));
  // The list in the drawer, and the favorite whose row takes the focus
  // once a confirmed Remove has taken its neighbour away.
  const library = useRef<HTMLElement>(null),
    focusAfterRemove = useRef<string | null>(null);
  const history = useInfiniteQuery({
    queryKey: ['api', 'inline-history', clusterId, user?.id],
    queryFn: ({ pageParam, signal }) =>
      request<Page<HistoryEntry>>(
        `/history${params({ cluster_id: clusterId, user_id: user?.id, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    enabled: mode === 'history',
  });
  const save = (
    items: Favorite[],
    done = 'Favorites saved in this browser',
  ) => {
    try {
      localStorage.setItem(key, JSON.stringify(items));
      setFavorites(items);
      toast(done);
      return true;
    } catch {
      toast(
        'Favorites could not be saved. Browser storage is unavailable.',
        'error',
      );
      return false;
    }
  };
  const historyPages = history.data?.pages;
  // The list is only shown in the drawer, so skip the work while it is closed
  // (this component re-renders on every editor keystroke through `sql`).
  const filtered = useMemo((): Item[] => {
    if (!mode) return [];
    // A run says when, as History does: "3 min ago", the exact time on
    // focus and hover.
    const entries: Item[] =
      mode === 'history'
        ? (historyPages?.flatMap((page) => page.items) ?? []).map((item) => ({
            id: item.id,
            name: runStatusWords(item.status),
            sql: item.sql,
            at: item.created_at,
          }))
        : favorites;
    const needle = search.toLocaleLowerCase();
    return entries.filter((item) =>
      `${item.name} ${item.sql}`.toLocaleLowerCase().includes(needle),
    );
  }, [mode, historyPages, favorites, search]);
  const toggleMode = (next: 'history' | 'favorites') => {
    setSearch('');
    setMode((value) => (value === next ? null : next));
  };
  return (
    <>
      <div className="query-library-toolbar">
        <Tip text="Query history">
          <Button
            className="icon"
            aria-label="History"
            aria-expanded={mode === 'history'}
            onClick={() => toggleMode('history')}
          >
            <History size={16} />
          </Button>
        </Tip>
        <Tip text="Favorites · saved in this browser">
          <Button
            className="icon"
            aria-label={`Favorites (${favorites.length})`}
            aria-expanded={mode === 'favorites'}
            onClick={() => toggleMode('favorites')}
          >
            <Bookmark size={16} />
          </Button>
        </Tip>
        <Tip text="Save favorite · this browser only">
          <Button
            className="icon"
            aria-label="Save favorite"
            disabled={busy || !sql.trim()}
            onClick={() => setSaving(true)}
          >
            <BookmarkPlus size={16} />
          </Button>
        </Tip>
      </div>
      <Modal
        open={!!mode}
        onOpenChange={(open) => {
          if (!open) setMode(null);
        }}
        drawer
        title={mode === 'history' ? 'Query history' : 'Local favorites'}
        description="Restore SQL into a new tab. Favorites are saved only in this browser."
      >
        <section
          ref={library}
          className="query-library"
          aria-label={
            mode === 'history' ? 'Inline query history' : 'Local favorites'
          }
        >
          <input
            aria-label="Search query library"
            placeholder="Search loaded queries…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {mode === 'history' && history.isPending ? (
            <Skeleton />
          ) : mode === 'history' && history.error ? (
            <ErrorPanel
              error={history.error}
              retry={() => void history.refetch()}
            />
          ) : filtered.length === 0 ? (
            <Empty
              title={search ? 'No matching queries' : 'Nothing here yet'}
              description={
                search
                  ? `Nothing ${mode === 'history' ? 'loaded' : 'saved'} matches “${search}”.`
                  : mode === 'history'
                    ? 'Run a query to see it here.'
                    : 'Save useful SQL as a favorite in this browser.'
              }
              action={
                search ? (
                  <Button onClick={() => setSearch('')}>Clear search</Button>
                ) : mode === 'favorites' ? (
                  <Button
                    disabled={busy || !sql.trim()}
                    onClick={() => setSaving(true)}
                  >
                    Save favorite
                  </Button>
                ) : undefined
              }
            />
          ) : (
            filtered.map((item) => (
              <article key={item.id} data-item={item.id}>
                <div className="inline wrap">
                  <strong>{item.name}</strong>
                  {item.at && (
                    <span className="muted">
                      <RelativeTime value={item.at} />
                    </span>
                  )}
                  <Button
                    data-restore
                    disabled={busy}
                    onClick={() => {
                      onRestore(item.sql);
                      setMode(null);
                    }}
                  >
                    Restore into tab
                  </Button>
                  {mode === 'favorites' && (
                    <Button variant="ghost" onClick={() => setRemoving(item)}>
                      Remove
                    </Button>
                  )}
                </div>
                <pre>{item.sql}</pre>
              </article>
            ))
          )}
          {mode === 'history' && history.hasNextPage && (
            <Button
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {history.isFetchingNextPage ? 'Loading…' : 'Load more queries'}
            </Button>
          )}
        </section>
      </Modal>
      <Confirm
        open={!!removing}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title="Remove this favorite?"
        description={`“${removing?.name ?? ''}” is removed from this browser. Its SQL is not kept anywhere else.`}
        confirmLabel="Remove favorite"
        danger
        onConfirm={() => {
          if (removing) {
            // The focus stays in the drawer: on the next row, else the one
            // before, else the search.
            const at = filtered.findIndex((item) => item.id === removing.id);
            focusAfterRemove.current =
              (filtered[at + 1] ?? filtered[at - 1])?.id ?? null;
            save(
              favorites.filter((favorite) => favorite.id !== removing.id),
              `“${removing.name}” was removed from this browser`,
            );
          }
          setRemoving(null);
        }}
        returnFocusTo={() => {
          const list = library.current,
            id = focusAfterRemove.current;
          return (
            (id &&
              list?.querySelector<HTMLElement>(
                `[data-item="${CSS.escape(id)}"] [data-restore]`,
              )) ||
            list?.querySelector<HTMLElement>('input') ||
            null
          );
        }}
      />
      <Modal
        open={saving}
        onOpenChange={setSaving}
        title="Save a favorite"
        description="Stored only in this browser, for your account and this cluster. SQL can contain sensitive values; use placeholders when possible."
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const name = String(
              new FormData(event.currentTarget).get('name'),
            ).trim();
            if (!name) return;
            if (
              save([
                ...favorites,
                {
                  id: crypto.randomUUID(),
                  name,
                  sql,
                },
              ])
            ) {
              onSaved();
              setSaving(false);
            }
          }}
        >
          <Field label="Favorite name">
            <input name="name" required maxLength={80} />
          </Field>
          <div className="dialog-actions">
            <Button type="submit" variant="primary">
              Save favorite
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
