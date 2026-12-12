import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { Schemas } from '@/lib/api';
import { qk } from '@/lib/query-keys';

export function makeUser(role: Schemas['Role'], workspaceId = 'ws-1'): Schemas['CurrentUser'] {
  return {
    user: {
      id: 'u-1',
      email: 'ada@example.com',
      displayName: 'Ada',
      createdAt: '2026-01-01T00:00:00Z',
    },
    workspaces: [{ id: workspaceId, name: 'Acme', slug: 'acme', role }],
    session: { id: 's-1', expiresAt: '2027-01-01T00:00:00Z' },
    csrfToken: 'csrf',
  };
}

export function renderWithProviders(
  routes: RouteObject[],
  {
    path,
    me,
    seed,
  }: { path: string; me?: Schemas['CurrentUser'] | null; seed?: (qc: QueryClient) => void },
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  if (me !== undefined) qc.setQueryData(qk.me, me);
  seed?.(qc);
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const ui = (children: ReactNode) => (
    <QueryClientProvider client={qc}>
      <TooltipProvider>{children}</TooltipProvider>
    </QueryClientProvider>
  );
  return { qc, router, ...render(ui(<RouterProvider router={router} />)) };
}
