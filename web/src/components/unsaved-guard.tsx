import { useEffect, useRef, useState } from 'react';
import { useBlocker, useNavigate, type Blocker } from 'react-router-dom';
import { Confirm } from './ui';

/** The guards that hold unsaved changes now: each one can ask before the
 * app leaves for another reason (logging out). */
const holding = new Set<(leave: () => void) => void>();
/** Set once the person agreed to lose the changes: the navigation that
 * follows (to the sign-in page) is not held again. */
let released = false;

/**
 * Run `leave` (such as logging out) at once when nothing is unsaved, or
 * after the person agrees, in the guard's own dialog, to lose the changes.
 */
export function leaveUnsaved(leave: () => void) {
  const ask = holding.values().next().value;
  if (!ask) return leave();
  ask(() => {
    released = true;
    leave();
  });
}
/** Leaving did not happen after all (logging out failed): hold again. */
export function holdUnsaved() {
  released = false;
}
/** The app itself moves on after an action that makes the changes moot
 * (the cluster they belong to was deleted): do not ask. */
export function releaseUnsaved() {
  released = true;
}

/**
 * While `when` holds, leaving the page asks first: another page or tab of
 * the console (a link, Back, the command palette) waits for a choice in a
 * dialog, logging out asks in the same dialog, and closing or reloading the
 * browser tab asks through the browser's own prompt.
 */
export function UnsavedChangesGuard({
  when,
  what = 'changes',
}: {
  when: boolean;
  /** What would be lost, such as "policy changes". */
  what?: string;
}) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      when &&
      !released &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search),
  );
  // Another way out of the page (logging out) waits here for a choice.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  useEffect(() => {
    if (!when) return;
    released = false;
    const ask = (leave: () => void) => setLeaving(() => leave);
    holding.add(ask);
    const hold = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older browsers show their prompt only when this is set.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', hold);
    return () => {
      holding.delete(ask);
      window.removeEventListener('beforeunload', hold);
    };
  }, [when]);
  // Each held navigation is answered once: going on and staying can both be
  // asked for (a dialog closing, a save landing, the form going away), and
  // the router refuses a second answer.
  const answered = useRef<unknown>(null);
  const answer = (held: Blocker, how: 'proceed' | 'reset') =>
    answerOnce(answered, held, how);
  // The changes were saved or discarded while a navigation waited: there
  // is nothing left to lose, so it goes on (a click right after Save).
  useEffect(() => {
    if (!when) answer(blocker, 'proceed');
  });
  // The form goes away while a navigation waits (its data was dropped): the
  // navigation goes on instead of waiting for a dialog that is gone.
  // The router forgets this blocker as the form goes, before this runs, so
  // the navigation is made again rather than let through.
  const latest = useRef(blocker);
  latest.current = blocker;
  const navigate = useNavigate();
  useEffect(
    () => () => {
      const held = latest.current;
      if (held.state === 'blocked' && answered.current !== held.location)
        navigate(held.location);
    },
    [navigate],
  );
  const loggingOut = !!leaving;
  return (
    <Confirm
      open={blocker.state === 'blocked' || loggingOut}
      onOpenChange={(open) => {
        if (open) return;
        answer(blocker, 'reset');
        setLeaving(null);
      }}
      title={
        loggingOut
          ? `Log out without saving your ${what}?`
          : `Leave without saving your ${what}?`
      }
      description={
        loggingOut
          ? 'They are not saved. If you log out now, they are lost.'
          : 'They are not saved. If you leave this page now, they are lost.'
      }
      danger
      confirmLabel={
        loggingOut ? 'Log out without saving' : 'Leave without saving'
      }
      onConfirm={() => {
        if (leaving) {
          setLeaving(null);
          leaving();
        } else answer(blocker, 'proceed');
      }}
    />
  );
}
/** Answer a held navigation, once: the router refuses a second answer. */
function answerOnce(
  answered: { current: unknown },
  held: Blocker,
  how: 'proceed' | 'reset',
) {
  if (held.state !== 'blocked' || answered.current === held.location) return;
  answered.current = held.location;
  held[how]();
}
