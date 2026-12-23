import { useMemo } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { ApprovalPage } from '../../api/types';
import { params, request } from '../../api/client';
import { VIEW_STATUS, type View } from '../../lib/approval-presentation';

/** What narrows every view alike: the counts of all views are of the same
 * selection. */
type Selection = { q?: string; cluster_id?: string };
type Data = { pages: ApprovalPage[] };
const KEY = ['api', 'approvals'] as const;

/**
 * The requests of one view, read a page at a time: one list of the server,
 * which filters, searches and orders it, and counts every view of the same
 * selection in the same answer. `reviewable` keeps, of the pending ones,
 * those this person may decide, the most urgent first.
 */
export function useRequestList(
  view: View,
  selection: Selection,
  reviewable: boolean,
) {
  const cache = useQueryClient();
  const filter = {
    ...selection,
    // The server's own list of what is reviewable; it is pending.
    status: reviewable ? undefined : VIEW_STATUS[view],
    mine: view === 'mine' ? 'true' : undefined,
    reviewable: reviewable ? 'true' : undefined,
  };
  const query = useInfiniteQuery({
    queryKey: [...KEY, filter],
    queryFn: ({ pageParam, signal }) =>
      request<ApprovalPage>(
        `/approvals${params({ ...filter, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    refetchInterval: 5000,
  });
  const pages = query.data?.pages;
  const items = useMemo(
    () => pages?.flatMap((page) => page.items) ?? [],
    [pages],
  );
  /** The counts as last read. While a view opens, those of the view it was
   * opened from stay, so the numbers do not blink. */
  const counts = pages
    ? pages.at(-1)?.counts
    : cache
        .getQueryCache()
        .findAll({ queryKey: KEY })
        .filter(({ queryKey: [, , other], state }) => {
          const read = other as Selection;
          return (
            !!state.data &&
            read.q === selection.q &&
            read.cluster_id === selection.cluster_id
          );
        })
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
        .map(({ state }) => (state.data as Data).pages.at(-1)?.counts)[0];
  return { query, items, counts };
}
