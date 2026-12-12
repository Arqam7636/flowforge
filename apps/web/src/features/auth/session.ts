import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { hasPermission, type Permission } from '@flowforge/contracts';
import { api, ApiError, setCsrfToken, unwrap, type Schemas } from '@/lib/api';
import { qk } from '@/lib/query-keys';

export type CurrentUser = Schemas['CurrentUser'];

/** Fetches /auth/me. A 401 resolves to `null` (signed out) rather than an error state. */
export async function fetchCurrentUser(signal?: AbortSignal): Promise<CurrentUser | null> {
  try {
    const me = await unwrap(api.GET('/auth/me', { signal }));
    setCsrfToken(me.csrfToken);
    return me;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      setCsrfToken(null);
      return null;
    }
    throw err;
  }
}

export function useSession() {
  return useQuery({
    queryKey: qk.me,
    queryFn: ({ signal }) => fetchCurrentUser(signal),
    staleTime: 60_000,
    retry: (count, err) =>
      !(err instanceof ApiError && err.status < 500 && err.status !== 0) && count < 2,
  });
}

/** Store a CurrentUser returned by login/register/password change as the session. */
export function useAcceptSession() {
  const qc = useQueryClient();
  return useCallback(
    (me: CurrentUser) => {
      setCsrfToken(me.csrfToken);
      qc.setQueryData(qk.me, me);
    },
    [qc],
  );
}

export function useMembership(workspaceId: string | undefined) {
  const { data } = useSession();
  return data?.workspaces.find((w) => w.id === workspaceId);
}

/** UI-only permission check (hides controls). The API enforces authorization on every request. */
export function useCan(workspaceId: string | undefined, permission: Permission): boolean {
  const membership = useMembership(workspaceId);
  return hasPermission(membership?.role, permission);
}
