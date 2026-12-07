// Why the sign-in page shows: a fixed set of reasons, passed in the
// router's history state by this app only, never read from the address.

/** The reasons the sign-in page can give, and the words for each. */
export const SIGN_IN_REASONS = {
  expired: 'Your session ended. Sign in again.',
  signed_out: 'You signed out.',
} as const;
export type SignInReason = keyof typeof SIGN_IN_REASONS;

/** The reason in a history state, if it is one of the fixed set. */
export function reasonOf(state: unknown): SignInReason | undefined {
  if (!state || typeof state !== 'object' || !('reason' in state)) return;
  const reason = (state as { reason: unknown }).reason;
  return typeof reason === 'string' && Object.hasOwn(SIGN_IN_REASONS, reason)
    ? (reason as SignInReason)
    : undefined;
}

/** Set while this browser has a session; it tells a session that ended
 * from a first visit. Holds no secret: only whether one was seen. */
const SEEN = 'vda.session.seen';

export function markSession(seen: boolean) {
  try {
    if (seen) localStorage.setItem(SEEN, '1');
    else localStorage.removeItem(SEEN);
  } catch {
    /* Without storage, an ended session reads as a first visit. */
  }
}

/** Whether this browser had a session, so a 401 means it ended. */
export function sessionSeen(): boolean {
  try {
    return localStorage.getItem(SEEN) === '1';
  } catch {
    return false;
  }
}
