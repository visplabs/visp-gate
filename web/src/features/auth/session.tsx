import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useResource } from '../../lib/query';
import type { User } from '../../api/types';
import { ErrorPanel, Skeleton } from '../../components/ui';
import { ApiError } from '../../api/errors';
import { rememberConsolePage } from '../../lib/page-title';
import { markSession, sessionSeen } from '../../lib/sign-in-reason';
const SessionContext = createContext<User | null>(null);
export const useUser = () => useContext(SessionContext);
export function Session({ children }: { children: ReactNode }) {
  const query = useResource<{ user: User }>('/auth/me');
  const location = useLocation();
  const signedOut =
    !query.data &&
    query.error instanceof ApiError &&
    query.error.status === 401;
  // No session: whoever signs in next may be someone else, so the help
  // pages no longer offer the console page this tab showed last.
  useEffect(() => {
    if (signedOut) rememberConsolePage(null);
  }, [signedOut]);
  // A session seen here, then a 401: the sign-in page says it ended. It is
  // said once: the mark goes with the session.
  const signedIn = !!query.data;
  useEffect(() => {
    if (signedIn || signedOut) markSession(signedIn);
  }, [signedIn, signedOut]);
  if (query.isPending) return <Skeleton />;
  if (query.error && !query.data) {
    if (signedOut)
      return (
        <Navigate
          to="/login"
          replace
          state={{
            from: location.pathname + location.search,
            ...(sessionSeen() && { reason: 'expired' }),
          }}
        />
      );
    return (
      <ErrorPanel error={query.error} retry={() => void query.refetch()} />
    );
  }
  return (
    <SessionContext.Provider value={query.data?.user ?? null}>
      {children}
    </SessionContext.Provider>
  );
}
export function AdminOnly({ children }: { children: ReactNode }) {
  const user = useUser();
  return user?.org_role === 'admin' ? (
    children
  ) : (
    <ErrorPanel error={new Error('Administrator access is required.')} />
  );
}
