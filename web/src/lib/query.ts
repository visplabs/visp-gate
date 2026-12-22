import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request, json } from '../api/client';
import { useToast } from '../components/ui/toast';
import { message } from './utils';
export const useResource = <T>(
  path: string,
  enabled = true,
  /** Read again this often, in milliseconds, while the page is visible. */
  refetchInterval?: number,
) =>
  useQuery({
    queryKey: ['api', path],
    queryFn: ({ signal }) => request<T>(path, { signal }),
    enabled,
    refetchInterval,
  });
/** Starts reads a page asks for, with the shell's own reads, rather than
 * after the page's code has arrived (the page reads the same keys). */
export function usePrefetch(paths: readonly string[], when: boolean) {
  const cache = useQueryClient();
  useEffect(() => {
    if (!when) return;
    for (const path of paths)
      void cache.prefetchQuery({
        queryKey: ['api', path],
        queryFn: ({ signal }) => request(path, { signal }),
      });
  }, [cache, paths, when]);
}
/** What waits for review, as the Overview reads it: the person's own
 * waiting requests and the requests they may review (the server ranks
 * these by risk and expiry). The Overview waits a moment for them, so the
 * shell starts them on the Overview. */
export const REVIEW_READS = {
  mine: '/approvals?mine=true&status=pending&limit=5',
  inbox: '/approvals?reviewable=true&limit=50',
} as const;
/** A read of REVIEW_READS. The shell has asked it already: if that failed
 * before the page arrived, the page shows the failure rather than asking
 * again as it mounts (Try again asks). */
export const useReviewRead = <T>(path: string) =>
  useQuery({
    queryKey: ['api', path],
    queryFn: ({ signal }) => request<T>(path, { signal }),
    retryOnMount: false,
    refetchInterval: 5000,
  });
/** A keyset-paged list, read to its end. For lists that a person must see
 * whole, such as the agents an administrator can stop. */
export const useAllPages = <T>(path: string) =>
  useQuery({
    queryKey: ['api', path],
    queryFn: async ({ signal }) => {
      const items: T[] = [];
      let cursor: string | null = null;
      // A hard stop, so a server fault can never loop forever.
      for (let page = 0; page < 100; page += 1) {
        const query: string = `?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const body = await request<{ items: T[]; next_cursor: string | null }>(
          `${path}${query}`,
          { signal },
        );
        items.push(...body.items);
        cursor = body.next_cursor;
        if (!cursor) break;
      }
      return { items };
    },
  });
export function useAction<T = unknown>(
  success = 'Saved',
  /** `quietErrors`: the caller shows the error in place, so no toast. */
  { quietErrors = false }: { quietErrors?: boolean } = {},
) {
  const cache = useQueryClient(),
    toast = useToast();
  return useMutation({
    // Forget a request as soon as nothing watches it. Its body can hold a
    // password and its answer a token; the default keeps both for minutes.
    gcTime: 0,
    mutationFn: ({
      path,
      method = 'POST',
      body,
    }: {
      path: string;
      method?: string;
      body?: unknown;
    }) => request<T>(path, json(method, body)),
    onSuccess: () => {
      void cache.invalidateQueries();
      if (success) toast(success);
    },
    onError: (error) => {
      if (!quietErrors) toast(message(error), 'error');
    },
  });
}
