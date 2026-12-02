import { useSearchParams } from 'react-router-dom';

/**
 * "Clear filters", the same on every list. The filters in the address go
 * in one step that Back undoes (editing a filter itself only replaces the
 * address), and the focus moves to `focus` (the list's first filter), as
 * the empty state that held the button goes away.
 */
export function useClearFilters(
  keys: readonly string[],
  focus: () => HTMLElement | null | undefined,
  /** Anything else to clear at the same time (a field's own state). */
  also?: () => void,
) {
  const [params, setParams] = useSearchParams();
  return () => {
    const next = new URLSearchParams(params);
    for (const key of keys) next.delete(key);
    also?.();
    setParams(next);
    focusSoon(focus);
  };
}
/** Focus `focus` once the list has drawn again. */
export function focusSoon(focus: () => HTMLElement | null | undefined) {
  requestAnimationFrame(() => focus()?.focus());
}
