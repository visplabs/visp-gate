import { createContext, useContext, useEffect } from 'react';

/** Set by the shell: a page that knows better names the browser tab. */
export const PageTitleContext = createContext<(title: string | null) => void>(
  () => undefined,
);

/** Names the browser tab while this page is shown, in place of the name the
 * shell would give it from the address ("support-assistant · Agent"). */
export function usePageTitle(title: string | null) {
  const set = useContext(PageTitleContext);
  useEffect(() => {
    // Null leaves the name to the shell, or to a page inside this one.
    if (title === null) return;
    set(title);
    return () => set(null);
  }, [set, title]);
}

/** The session key of the console page this browser tab showed last. */
const LAST_CONSOLE_PAGE = 'vda.lastPage';

/** While the session has expired and nobody has signed in again, a move
 * of the page (Back, Forward) is not remembered: whoever signs in next may
 * be someone else. */
let held = false;
export function holdConsolePage(hold: boolean) {
  held = hold;
}

/** Records `path` as the console page this tab shows. Null forgets it: the
 * session has ended, and the next person to sign in in this tab must not be
 * sent to the page the last one was on. */
export function rememberConsolePage(path: string | null) {
  if (path !== null && held) return;
  try {
    if (path === null) sessionStorage.removeItem(LAST_CONSOLE_PAGE);
    else sessionStorage.setItem(LAST_CONSOLE_PAGE, path);
  } catch {
    // Storage refused (a private window): the help page opens the console.
  }
}

/** The console page this tab showed last, as a path of this site. */
export function lastConsolePage(): string | null {
  try {
    const path = sessionStorage.getItem(LAST_CONSOLE_PAGE);
    return path && /^\/(?!\/)/.test(path) ? path : null;
  } catch {
    return null;
  }
}
