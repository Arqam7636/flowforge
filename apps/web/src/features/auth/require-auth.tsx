import { type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { ErrorState, Spinner } from '@/components/ui/states';
import { useSession } from './session';

export function FullScreenStatus({ children }: { children: ReactNode }) {
  return <div className="flex min-h-dvh items-center justify-center bg-background">{children}</div>;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  if (session.isPending) {
    return (
      <FullScreenStatus>
        <Spinner className="size-5" />
        <span className="sr-only">Checking your session</span>
      </FullScreenStatus>
    );
  }
  if (session.isError) {
    return (
      <FullScreenStatus>
        <ErrorState error={session.error} onRetry={() => void session.refetch()} />
      </FullScreenStatus>
    );
  }
  if (!session.data) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return <>{children}</>;
}

/** Sends signed-in users away from the auth pages. */
export function RedirectIfAuthenticated({ children }: { children: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  if (session.data) {
    const next = new URLSearchParams(location.search).get('next');
    return <Navigate to={safeNext(next)} replace />;
  }
  return <>{children}</>;
}

/** Only allow same-origin relative redirects (prevents open redirects via ?next=). */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  return next;
}
