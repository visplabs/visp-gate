import { useEffect, useRef, useState } from 'react';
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

/**
 * A text field whose value lives in the address (a search). The field
 * keeps its own text, so keys typed faster than the address comes back
 * are not undone by an older address; a change of the address from
 * elsewhere (Back, a link, Clear filters) is put into the field.
 */
export function useAddressText(
  inAddress: string,
  write: (text: string) => void,
) {
  const [text, setText] = useState(inAddress);
  // What the field wrote and has not seen come back yet.
  const wrote = useRef<string[]>([]);
  useEffect(() => {
    const own = wrote.current.lastIndexOf(inAddress);
    wrote.current = own < 0 ? [] : wrote.current.slice(own + 1);
    if (own < 0) setText(inAddress);
  }, [inAddress]);
  return {
    value: text,
    onChange: (event: { target: { value: string } }) => {
      const next = event.target.value;
      setText(next);
      wrote.current.push(next);
      write(next);
    },
  };
}
