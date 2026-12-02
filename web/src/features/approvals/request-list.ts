import { useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { Approval, Page } from '../../api/types';
import { params, request } from '../../api/client';

type Filter = {
  cluster_id?: string;
  status?: Approval['status'];
  mine?: 'true';
};
const usePages = (filter: Filter, enabled = true) =>
  useInfiniteQuery({
    queryKey: ['api', 'approvals', filter],
    queryFn: ({ pageParam, signal }) =>
      request<Page<Approval>>(
        `/approvals${params({ ...filter, limit: 50, cursor: pageParam })}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    refetchInterval: 5000,
    enabled,
  });
/** The order the server lists requests in. */
const newestFirst = (a: Approval, b: Approval) =>
  b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);

/**
 * The requests of one view, read a page at a time. The server filters one
 * status at a time. Pending is one status. Approved holds two (approved,
 * and running now), so it reads a filtered list for each and shows them as
 * one: neither view then opens on "none in the loaded" while its requests
 * lie past newer ones of other views. Done holds five statuses: it reads
 * every request, as All does, and keeps its own.
 */
export function useRequestList(tab: string, cluster_id: string | undefined) {
  const first = usePages({
    cluster_id,
    status: tab === 'pending' || tab === 'approved' ? tab : undefined,
    mine: tab === 'mine' ? 'true' : undefined,
  });
  const two = tab === 'approved';
  const running = usePages({ cluster_id, status: 'executing' }, two);
  const lists = two ? [first, running] : [first];
  const firstData = first.data,
    runningData = two ? running.data : undefined;
  const data = useMemo(() => {
    if (!firstData || (two && !runningData)) return undefined;
    const items = firstData.pages.flatMap((page) => page.items);
    if (!runningData) return items;
    // A write may start between the two reads and be in both: once.
    const byId = new Map(
      [...items, ...runningData.pages.flatMap((page) => page.items)].map(
        (item) => [item.id, item],
      ),
    );
    return [...byId.values()].sort(newestFirst);
  }, [firstData, runningData, two]);
  return {
    /** The requests loaded so far, newest first. */
    data,
    isPending: lists.some((list) => list.isPending),
    error: lists.find((list) => list.error)?.error ?? null,
    hasNextPage: lists.some((list) => list.hasNextPage),
    isFetchingNextPage: lists.some((list) => list.isFetchingNextPage),
    isFetchNextPageError: lists.some((list) => list.isFetchNextPageError),
    fetchNextPage: () =>
      Promise.all(
        lists
          .filter((list) => list.hasNextPage)
          .map((list) => list.fetchNextPage()),
      ),
    refetch: () => Promise.all(lists.map((list) => list.refetch())),
  };
}

/**
 * Every request read since the page opened, each as it was last read. The
 * count of a view that is not read to its end is made from these, so it
 * does not fall when another view is opened.
 */
export function useRemembered(read: readonly Approval[]) {
  const [known, setKnown] = useState<ReadonlyMap<string, Approval>>(
    () => new Map(),
  );
  const [seen, setSeen] = useState<readonly Approval[] | null>(null);
  if (read !== seen) {
    setSeen(read);
    setKnown((before) => {
      const next = new Map(before);
      for (const item of read) next.set(item.id, item);
      return next;
    });
  }
  return known;
}
